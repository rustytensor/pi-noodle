import type { Theme } from "@earendil-works/pi-coding-agent";
import {
	CURSOR_MARKER, Editor, Input, decodeKittyPrintable, isKeyRelease, matchesKey, parseKey,
	sliceByColumn, truncateToWidth, visibleWidth, wrapTextWithAnsi,
	type Component, type Focusable, type KeybindingsManager, type TUI,
	type TuiMouseEvent, type TuiMouseEventResult,
} from "@earendil-works/pi-tui";
import { laneLabel } from "./legacy-aliases.js";
import { sanitizeMemoryText } from "./memory-content.js";
import { noodleSurface } from "./overlay-layout.js";
import type { MemoryEditorBackend, MemoryEditorPage, MemoryEditorQuery, MemoryEditorScope, MemoryNoteDraft, MemoryNoteSummary } from "./memory-editor-types.js";
import type { MemoryCategory, MemoryLane, MemoryRecord } from "./memory-types.js";

const BODY_BYTES = 16 * 1024, TITLE_POINTS = 160, PAGE_SIZE = 20;
const START = "\x1b[200~", END = "\x1b[201~";
const CATEGORIES: MemoryCategory[] = ["user", "feedback", "project", "reference"];
const SCOPES: MemoryEditorScope[] = ["current", "project", "global", "all"];
const LANES: (MemoryLane | undefined)[] = [undefined, "main", "jarvis", "manual"]; // Stored identifier from pi-jarvis: never rename (existing users' data and keys).
type Mode = "browse" | "inspect" | "form" | "search" | "help" | "review" | "paused" | "actions";
const BROWSER_FIELDS = ["notes", "scope", "category", "source", "sort", "search", "new", "edit", "more", "clear", "close", "preview"];
const BROWSER_SECTIONS = [0, 5, 1, 6, 11];
type HitRegion = { x: number; y: number; width: number; height: number; kind: "control" | "row" | "preview" | "form" | "action"; id: number };
const ACTIONS = ["Duplicate memory", "Delete memories…", "Refresh list", "Keyboard help", "Back to memories"];
type Review = {
	kind: "save" | "delete" | "discard";
	back: Mode;
	action?: "back" | "close" | "reload";
	draft?: MemoryNoteDraft;
	expected?: MemoryRecord;
	records?: MemoryRecord[];
	scope: MemoryEditorScope;
	page: number;
	seen: Set<number>;
	geometry?: string;
	pages: number;
};

/** Human-only note editor. Rendering is cached-data-only; no host dialogs or record polling. */
export class MemoryEditorOverlay implements Component, Focusable {
	private _focused = false;
	private disposed = false;
	private paused = "";
	private epoch = 0;
	private revision = 0;
	private busy = "";
	private mutating = false;
	private notice = "";
	private needsRefresh = false;
	private unsubscribe?: () => void;
	private closeCallback?: () => void;
	private mode: Mode = "browse";
	private helpBack: Mode = "browse";
	private query: MemoryEditorQuery = { scope: "current", sort: "updated", offset: 0, limit: PAGE_SIZE };
	private page: MemoryEditorPage = { records: [], total: 0, offset: 0, nextOffset: null };
	private index = 0;
	private listTop = 0;
	private listHeight = 1;
	private browserFocus = 0;
	private browserFocusUsed = false;
	private actionIndex = 0;
	private actionsBack: "browse" | "inspect" = "browse";
	private hits: HitRegion[] = [];
	private presentationFits = false;
	private mouseFrame?: { revision: number; columns: number; rows: number; width: number; height: number };
	private previewSeq = 0;
	private record?: MemoryRecord;
	private inspectScroll = 0;
	private inspectLines = 0;
	private viewport = 1;
	private selected = new Map<string, MemoryNoteSummary>();
	private title = new Input({ prompt: "" });
	private search = new Input({ prompt: "" });
	private body: Editor;
	private expected?: MemoryRecord;
	private baseline?: MemoryNoteDraft;
	private category: MemoryCategory = "project";
	private scope: "project" | "global" = "project";
	private formFocus = 0;
	private conflict = false;
	private originalTitle?: { raw: string; shown: string };
	private originalBody?: { raw: string; shown: string };
	private review?: Review;
	private frame?: { revision: number; columns: number; rows: number; review?: Review; page?: number };
	// Framing is owned outside all inputs, and survives access invalidation as a discard-only drain.
	private inPaste = false;
	private startTail = "";
	// A legacy ESC is also the first byte of START. Only a subsequent Enter resolves back/close;
	// never use a timer or a second ESC to release the host modal's input ownership.
	private backArmed = false;
	private endTail = "";
	private pasteText = "";
	private pasteTarget?: "title" | "body" | "search";
	private pasteRejected = false;

	constructor(
		private readonly tui: TUI,
		private readonly theme: Theme,
		private readonly keybindings: KeybindingsManager,
		private readonly backend: MemoryEditorBackend,
		onClose: () => void,
	) {
		this.closeCallback = onClose;
		this.body = this.newBody();
		if (!this.active()) return;
		this.unsubscribe = backend.onChange?.(() => {
			if (this.disposed || this.paused || !this.active()) return;
			this.needsRefresh = true;
			this.notice = "Notes changed; R refreshes the browser. Drafts and reviewed versions are preserved.";
			this.changed();
		});
		this.refresh(); // Explicit command admission, not render-time I/O.
	}

	get focused(): boolean { return this._focused; }
	set focused(value: boolean) {
		this._focused = !this.disposed && value;
		if (!this._focused) this.backArmed = false; // Retain possible framing, not a stale exit gesture.
		this.frame = undefined; this.mouseFrame = undefined;
		this.focusChildren();
	}

	isDirty(): boolean {
		if (!this.baseline || this.disposed || this.paused) return false;
		const draft = this.draft();
		return draft.title !== this.baseline.title || draft.text !== this.baseline.text
			|| draft.category !== this.baseline.category || draft.scope !== this.baseline.scope;
	}

	invalidateAccess(reason: string): void {
		if (this.disposed || this.paused) return;
		this.epoch++;
		this.paused = "Memory access paused. " + display(reason);
		this.mode = "paused";
		this.wipe();
		this.unsubscribe?.(); this.unsubscribe = undefined;
		this.changed();
	}

	dispose(): void {
		if (this.disposed) return;
		this.disposed = true; this._focused = false; this.epoch++;
		this.unsubscribe?.(); this.unsubscribe = undefined;
		this.closeCallback = undefined;
		this.wipe();
		this.pasteText = this.startTail = this.endTail = ""; this.inPaste = false;
	}

	private wipe(): void {
		this.page = { records: [], total: 0, offset: 0, nextOffset: null };
		this.record = this.expected = this.baseline = this.review = undefined;
		this.originalTitle = this.originalBody = undefined;
		this.selected.clear(); this.query = { scope: "current", sort: "updated", limit: PAGE_SIZE, offset: 0 };
		this.title = new Input({ prompt: "" }); this.search = new Input({ prompt: "" });
		// Drop editors, undo stacks and kill rings rather than merely setText("").
		this.body = this.newBody();
		this.pasteText = ""; this.pasteTarget = undefined; this.pasteRejected = true; this.backArmed = false;
		this.busy = this.notice = ""; this.mutating = this.needsRefresh = this.conflict = false;
		this.frame = undefined; this.focusChildren();
	}

	private newBody(): Editor {
		const editor = new Editor(this.tui, {
			borderColor: (text) => this.theme.fg("borderMuted", text),
			selectList: { selectedPrefix: (t) => this.theme.fg("accent", t), selectedText: (t) => this.theme.fg("text", t),
				description: (t) => this.theme.fg("muted", t), scrollInfo: (t) => this.theme.fg("dim", t), noMatch: (t) => this.theme.fg("warning", t) },
		}, { paddingX: 0 });
		editor.disableSubmit = true;
		return editor;
	}

	private active(): boolean {
		if (this.disposed || this.paused) return false;
		try { this.backend.ensureActive(); return true; }
		catch { this.invalidateAccess("Reopen with a fresh command after restoring access."); return false; }
	}

	private changed(): void {
		this.revision++; this.frame = undefined; this.mouseFrame = undefined; this.focusChildren();
		if (!this.disposed) this.tui.requestRender();
	}

	private focusChildren(): void {
		const editing = this.focused && !this.paused && !this.busy;
		this.title.focused = editing && this.mode === "form" && this.formFocus === 0;
		this.body.focused = editing && this.mode === "form" && this.formFocus === 1;
		this.search.focused = editing && this.mode === "search";
	}

	private async operation<T>(label: string, work: () => T | Promise<T>, done: (value: T) => void, mutation = false): Promise<void> {
		if (this.busy || !this.active()) return;
		const epoch = this.epoch;
		this.busy = label; this.mutating = mutation; this.changed();
		try {
			const result = await work();
			if (this.disposed || this.paused || epoch !== this.epoch || !this.active()) return;
			this.busy = ""; this.mutating = false; done(result);
		} catch (error) {
			if (this.disposed || this.paused || epoch !== this.epoch || !this.active()) return;
			this.busy = ""; this.mutating = false;
			this.conflict = /conflict|changed|missing|no longer|stale/i.test(error instanceof Error ? error.message : "");
			this.notice = operationError(error);
			if (this.mode === "review") { this.mode = this.review?.back ?? "browse"; this.review = undefined; }
		}
		if (!this.disposed && !this.paused && epoch === this.epoch) this.changed();
	}

	private refresh(offset = this.query.offset ?? 0): void {
		const query = { ...this.query, offset };
		void this.operation("Loading notes…", () => this.backend.list(query), (page) => {
			this.query = query; this.page = { ...page, records: page.records.map((r) => ({ ...r })) };
			const inspected = this.mode === "inspect" ? this.record?.id : undefined;
			const detailIndex = inspected === undefined ? -1 : page.records.findIndex((row) => row.id === inspected);
			this.index = detailIndex >= 0 ? detailIndex : Math.min(this.index, Math.max(0, page.records.length - 1));
			this.listTop = 0; this.inspectScroll = 0;
			this.previewSeq++; this.record = undefined;
			this.needsRefresh = false;
			const filtered = query.scope !== "current" || query.category || query.lane || query.query;
			this.notice = page.total ? "" : filtered
				? "No notes match. F2–F5 adjust filters · Ctrl+F searches · N creates a note."
				: "No curated notes here yet. N creates your first note · F1 shows all keys.";
			if (this.mode === "inspect") {
				// Re-enter details only after an explicit read of the same note succeeds.
				this.mode = "browse";
				if (detailIndex >= 0) { this.load("inspect", inspected); return; }
			}
			this.preview();
		});
	}

	/** Best-effort read-only preview of the highlighted row; Enter still loads with full error handling. */
	private preview(id = this.page.records[this.index]?.id): void {
		if (this.disposed || this.paused || this.mode !== "browse" || !this.active()) return;
		if (!id || this.record?.id === id) return;
		const scope = this.query.scope, epoch = this.epoch, sequence = ++this.previewSeq;
		try {
			void Promise.resolve(this.backend.get(id, scope)).then((record) => {
				if (this.disposed || this.paused || epoch !== this.epoch || sequence !== this.previewSeq || this.mode !== "browse"
					|| this.page.records[this.index]?.id !== id || !record || record.kind !== "note") return;
				this.record = clone(record); this.inspectScroll = 0; this.changed();
			}).catch(() => { /* Preview stays silent on failure; the explicit Enter load reports errors. */ });
		} catch { /* Preview is best effort and never blocks or warns on its own. */ }
	}

	private load(action: "inspect" | "edit" | "duplicate", id = this.page.records[this.index]?.id): void {
		if (!id) { this.notice = "Choose a note first."; this.changed(); return; }
		const scope = this.query.scope;
		void this.operation("Reading note…", () => this.backend.get(id, scope), (record) => {
			if (!record || record.kind !== "note") { this.notice = "Note no longer available. R refreshes."; return; }
			this.record = clone(record); this.inspectScroll = 0;
			if (action === "inspect") this.mode = "inspect";
			else this.startForm(action === "edit" ? record : undefined, action === "duplicate" ? record : undefined);
		});
	}

	private startForm(expected?: MemoryRecord, duplicate?: MemoryRecord): void {
		this.expected = expected ? clone(expected) : undefined;
		const source = expected ?? duplicate;
		this.title = new Input({ prompt: "" }); this.body = this.newBody();
		const title = duplicate ? copyTitle(duplicate.title) : source?.title ?? "";
		const text = source?.text ?? "";
		this.originalTitle = textError(title, "title") ? { raw: title, shown: display(title) } : undefined;
		this.originalBody = UNSAFE.test(text) ? { raw: text, shown: display(text, true) } : undefined;
		this.title.setValue(this.originalTitle?.shown ?? title); this.title.handleInput("\x05");
		this.body.setText(this.originalBody?.shown ?? text);
		this.category = source?.category ?? "project"; this.scope = source?.scope ?? "project";
		this.baseline = expected ? this.draft() : { title: "", text: "", category: this.category, scope: this.scope };
		this.formFocus = 0; this.mode = "form"; this.conflict = false;
		this.notice = this.originalTitle || this.originalBody ? "Historical controls shown as literal escapes only. Original text is unchanged until you edit that field; review any replacement before saving."
			: duplicate ? "Duplicate is create-only. Choose a distinct title; origin for the new note is manual." : "";
	}

	private draft(): MemoryNoteDraft {
		const title = this.title.getValue(), text = this.body.getExpandedText();
		return { title: this.originalTitle?.shown === title ? this.originalTitle.raw : title,
			text: this.originalBody?.shown === text ? this.originalBody.raw : text, category: this.category, scope: this.scope };
	}

	private destination(draft: MemoryNoteDraft, expected = this.expected): string {
		return draft.scope === "global" ? "GLOBAL — may be recalled across projects" :
			"PROJECT — " + display(expected?.scope === "project" ? expected.project : this.backend.projectLabel);
	}

	private beginSave(): void {
		const draft = this.draft();
		const error = draftError(draft);
		if (error) { this.notice = error; this.changed(); return; }
		if (this.conflict) { this.notice = "Conflict: draft preserved. Ctrl+R reviews discarding it and reloads the current note; no force overwrite."; this.changed(); return; }
		this.review = { kind: "save", back: "form", draft, expected: this.expected ? clone(this.expected) : undefined,
			scope: this.query.scope, page: 0, seen: new Set(), pages: 0 };
		this.mode = "review"; this.notice = ""; this.changed();
	}

	private beginDelete(single = false): void {
		const ids = !single && this.selected.size ? [...this.selected.keys()] : [this.mode === "inspect" ? this.record?.id : this.page.records[this.index]?.id].filter((id): id is string => Boolean(id));
		if (!ids.length || ids.length > 50) { this.notice = "Select 1–50 notes for deletion."; this.changed(); return; }
		const scope = this.query.scope, epoch = this.epoch;
		void this.operation("Preparing exact deletion review…", async () => {
			const records: MemoryRecord[] = [];
			for (const id of ids) {
				if (epoch !== this.epoch || !this.active()) throw new Error("Access expired");
				const record = await this.backend.get(id, scope);
				if (!record || record.kind !== "note") throw new Error("Note missing");
				records.push(clone(record));
			}
			return records;
		}, (records) => {
			this.review = { kind: "delete", back: "browse", records, scope, page: 0, seen: new Set(), pages: 0 };
			this.mode = "review"; this.notice = "";
		});
	}

	private discard(action: "back" | "close" | "reload"): void {
		this.review = { kind: "discard", back: this.mode, action, scope: this.query.scope, page: 0, seen: new Set(), pages: 0 };
		this.mode = "review"; this.notice = ""; this.changed();
	}

	private approve(): void {
		const review = this.review, frame = this.frame;
		if (!review || !frame || frame.review !== review || frame.page !== review.page || frame.revision !== this.revision
			|| !this.focused || this.busy || frame.columns !== this.tui.terminal.columns || frame.rows !== this.tui.terminal.rows
			|| review.pages === 0 || review.seen.size !== review.pages) {
			this.notice = "Approval blocked: focus and display every review page in a valid layout first."; this.changed(); return;
		}
		if (review.kind === "discard") {
			const id = this.expected?.id;
			this.clearForm(); this.review = undefined;
			if (review.action === "close") { this.close(); return; }
			this.mode = "browse";
			if (review.action === "reload" && id) this.load("edit", id);
			this.changed();
		} else if (review.kind === "save") {
			void this.operation("Saving reviewed note…", () => review.expected
				? this.backend.update(clone(review.expected), { ...review.draft! }, review.scope)
				: this.backend.create({ ...review.draft! }), (record) => {
				this.clearForm(); this.review = undefined; this.record = clone(record); this.inspectScroll = 0; this.mode = "inspect";
				this.notice = "Note saved. R refreshes the browser."; this.needsRefresh = true;
			}, true);
		} else {
			void this.operation("Deleting reviewed notes…", () => this.backend.forget(review.records!.map(clone), review.scope), (count) => {
				this.review = undefined; this.selected.clear(); this.record = undefined; this.mode = "browse";
				this.notice = `${count} note(s) forgotten. Prior transcripts, viewed output and backups are not erased. R refreshes.`;
				this.needsRefresh = true;
			}, true);
		}
	}

	private clearForm(): void {
		this.title = new Input({ prompt: "" }); this.body = this.newBody();
		this.expected = this.baseline = undefined; this.originalTitle = this.originalBody = undefined; this.conflict = false;
	}

	private close(): void {
		const callback = this.closeCallback;
		this.dispose(); callback?.(); // Only explicit user close; never disposal/invalidation/late completion.
	}

	handleInput(data: string): void {
		if (this.disposed || !data) return;
		const framing = this.consumePaste(data);
		if (framing === "consumed" || isKeyRelease(data) || !this.focused) return;
		const kb = this.keybindings;
		if (framing !== "back" && (matchesKey(data, "escape") || kb.matches(data, "tui.select.cancel"))) {
			// Complete protocol Escape/custom cancel uses the same discoverable two-key gesture.
			this.startTail = "\x1b"; this.backArmed = true; this.changed(); return;
		}
		const escape = framing === "back";
		if (this.paused) { if (escape) this.close(); return; }
		if (!this.active()) return;
		if (this.busy) {
			if (escape && !this.mutating && !this.isDirty()) this.close();
			return;
		}
		if (this.mode === "review") {
			if (escape || data === "n" || data === "N") { this.mode = this.review?.back ?? "browse"; this.review = undefined; this.notice = "Review cancelled; nothing approved."; this.changed(); }
			else if (data === "y" || data === "Y" || matchesKey(data, "enter")) this.approve();
			else if (matchesKey(data, "pageDown") || matchesKey(data, "right") || matchesKey(data, "down")) this.reviewPage(1);
			else if (matchesKey(data, "pageUp") || matchesKey(data, "left") || matchesKey(data, "up")) this.reviewPage(-1);
			return;
		}
		if (this.mode === "actions") {
			if (escape) { this.mode = this.actionsBack; this.changed(); }
			else if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
				this.actionIndex = (this.actionIndex + (kb.matches(data, "tui.select.up") ? ACTIONS.length - 1 : 1)) % ACTIONS.length; this.changed();
			} else if (matchesKey(data, "enter")) {
				this.mode = this.actionsBack;
				if (this.actionIndex === 0) this.load("duplicate", this.mode === "inspect" ? this.record?.id : undefined);
				else if (this.actionIndex === 1) this.beginDelete();
				else if (this.actionIndex === 2) this.refresh();
				else if (this.actionIndex === 3) { this.helpBack = this.mode; this.mode = "help"; this.inspectScroll = 0; }
				this.changed();
			}
			return;
		}
		if (this.mode === "help") {
			if (escape || matchesKey(data, "f1")) { this.mode = this.helpBack; this.inspectScroll = 0; this.changed(); }
			else this.scrollInput(data);
			return;
		}
		if (matchesKey(data, "f1")) { this.helpBack = this.mode; this.mode = "help"; this.inspectScroll = 0; this.changed(); return; }
		if (this.mode === "form") {
			if (matchesKey(data, "ctrl+s")) { this.beginSave(); return; }
			if (matchesKey(data, "ctrl+r") && this.expected) { this.discard("reload"); return; }
			if (escape) {
				if (this.isDirty()) this.discard("back");
				else { this.clearForm(); this.mode = "browse"; this.changed(); }
				return;
			}
			if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
				this.formFocus = (this.formFocus + (matchesKey(data, "tab") ? 1 : 5)) % 6; this.changed(); return;
			}
			if (this.formFocus >= 4) {
				if (matchesKey(data, "enter") || matchesKey(data, "space")) {
					if (this.formFocus === 4) this.beginSave();
					else if (this.isDirty()) this.discard("back");
					else { this.clearForm(); this.mode = "browse"; this.changed(); }
				}
				return;
			}
			if (this.formFocus < 2) this.editInput(data, this.formFocus ? "body" : "title");
			else if (matchesKey(data, "enter") || matchesKey(data, "space") || matchesKey(data, "right") || matchesKey(data, "left")) {
				if (this.formFocus === 2) this.category = cycle(CATEGORIES, this.category, matchesKey(data, "left") ? -1 : 1);
				else this.scope = this.scope === "project" ? "global" : "project";
				this.changed();
			}
			return;
		}
		if (this.mode === "search") {
			if (escape) { this.mode = "browse"; this.search = new Input({ prompt: "" }); this.changed(); }
			else if (matchesKey(data, "enter") || kb.matches(data, "tui.input.submit")) {
				this.query.query = this.search.getValue(); this.query.offset = 0; this.selected.clear(); this.record = undefined;
				this.mode = "browse"; this.browserFocus = 0; this.browserFocusUsed = false; this.changed(); this.refresh(0);
			} else this.editInput(data, "search");
			return;
		}
		if (escape) {
			if (this.mode === "inspect") { this.mode = "browse"; this.changed(); }
			else this.close();
			return;
		}
		if (matchesKey(data, "ctrl+f")) { this.openSearch(); return; }
		if (matchesKey(data, "ctrl+o")) { this.openActions(); return; }
		if (data === "r" || data === "R") { this.refresh(); return; }
		if (data === "n" || data === "N") { this.startForm(); this.changed(); return; }
		if (data === "e" || data === "E") { this.load("edit", this.mode === "inspect" ? this.record?.id : undefined); return; }
		if (data === "d" || data === "D") { this.load("duplicate", this.mode === "inspect" ? this.record?.id : undefined); return; }
		if (matchesKey(data, "delete") || matchesKey(data, "ctrl+d")) { this.beginDelete(); return; }
		if (matchesKey(data, "ctrl+delete")) { this.beginDelete(true); return; }
		if (matchesKey(data, "tab") || matchesKey(data, "shift+tab")) {
			const section = this.browserFocus >= 1 && this.browserFocus <= 4 ? 1 : this.browserFocus >= 6 && this.browserFocus <= 10 ? 6 : this.browserFocus;
			this.browserFocus = cycle(BROWSER_SECTIONS, section, matchesKey(data, "tab") ? 1 : -1);
			this.browserFocusUsed = true; this.changed(); return;
		}
		if (this.browserFocus >= 1 && this.browserFocus <= 4 && (matchesKey(data, "up") || matchesKey(data, "down"))) {
			this.browserFocus = cycle([1, 2, 3, 4], this.browserFocus, matchesKey(data, "up") ? -1 : 1); this.changed(); return;
		}
		if (this.browserFocus >= 6 && this.browserFocus <= 10 && (matchesKey(data, "left") || matchesKey(data, "right"))) {
			this.browserFocus = cycle([6, 7, 8, 9, 10], this.browserFocus, matchesKey(data, "left") ? -1 : 1); this.changed(); return;
		}
		if (this.browserFocus === 11) {
			if (matchesKey(data, "enter")) { this.browserFocus = 0; this.load("inspect"); }
			else this.scrollInput(data);
			return;
		}
		const filter = ["f2", "f3", "f4", "f5"].findIndex((key) => matchesKey(data, key as "f2"));
		if (filter >= 0) { this.cycleFilter(filter + 1); return; }
		if (this.browserFocus && (matchesKey(data, "enter") || matchesKey(data, "space") || matchesKey(data, "left") || matchesKey(data, "right"))) {
			if (this.browserFocus <= 4) { this.cycleFilter(this.browserFocus, matchesKey(data, "left") ? -1 : 1); return; }
			if (!matchesKey(data, "enter") && !matchesKey(data, "space")) return;
			if (this.browserFocus === 5) this.openSearch();
			else if (this.browserFocus === 6) { this.startForm(); this.changed(); }
			else if (this.browserFocus === 7) this.load("edit", this.mode === "inspect" ? this.record?.id : undefined);
			else if (this.browserFocus === 8) this.openActions();
			else if (this.browserFocus === 9) {
				this.query = { scope: "current", sort: "updated", offset: 0, limit: PAGE_SIZE };
				this.selected.clear(); this.record = undefined; this.index = 0; this.mode = "browse"; this.refresh(0);
			} else this.close();
			return;
		}
		if (this.mode === "inspect") { this.scrollInput(data); return; }
		if (data === "]" || kb.matches(data, "tui.select.pageDown")) { if (this.page.nextOffset !== null) this.refresh(this.page.nextOffset); return; }
		if (data === "[" || kb.matches(data, "tui.select.pageUp")) { this.refresh(Math.max(0, this.page.offset - PAGE_SIZE)); return; }
		if (kb.matches(data, "tui.select.up") || kb.matches(data, "tui.select.down")) {
			this.index = Math.max(0, Math.min(this.page.records.length - 1, this.index + (kb.matches(data, "tui.select.up") ? -1 : 1))); this.changed(); this.preview();
		} else if (matchesKey(data, "space")) {
			const record = this.page.records[this.index];
			if (record) {
				if (this.selected.has(record.id)) this.selected.delete(record.id);
				else if (this.selected.size < 50) this.selected.set(record.id, { ...record });
				else this.notice = "Selection limit is 50. Unselect a note before adding another.";
				this.changed();
			}
		} else if (matchesKey(data, "ctrl+u")) { this.selected.clear(); this.changed(); }
		else if (kb.matches(data, "tui.select.confirm")) this.load("inspect");
	}

	private openSearch(): void {
		this.search = new Input({ prompt: "" }); this.search.setValue(this.query.query ?? ""); this.search.handleInput("\x05");
		this.mode = "search"; this.changed();
	}

	private openActions(): void {
		this.actionsBack = this.mode === "inspect" ? "inspect" : "browse";
		this.actionIndex = 0; this.mode = "actions"; this.changed();
	}

	/** Keep the focused control visible even when a whole toolbar cannot fit. */
	private controls(items: { id: number; label: string }[], focus: number, width: number, row: number, kind: "control" | "form" = "control"): string {
		let start = Math.max(0, items.findIndex((item) => item.id === focus));
		const label = (item: { id: number; label: string }) => `${item.id === focus ? ">" : ""}[ ${item.label} ]`;
		while (start > 0 && visibleWidth(items.slice(start - 1).map(label).join(" ")) <= width) start--;
		let x = 0;
		const text = items.slice(start).map((item) => {
			const text = label(item), size = visibleWidth(text);
			if (x + size <= width) this.hits.push({ x, y: row, width: size, height: 1, kind, id: item.id });
			x += size + 1;
			return this.theme.fg(item.id === focus ? "accent" : "text", item.id === focus && this.focused ? `\x1b[7m${text}\x1b[27m` : text);
		}).join(" ");
		return truncateToWidth(text, width, "…", true);
	}

	private cycleFilter(field: number, direction = 1): void {
		if (field === 1) this.query.scope = cycle(SCOPES, this.query.scope, direction);
		else if (field === 2) this.query.category = cycle([undefined, ...CATEGORIES], this.query.category, direction);
		else if (field === 3) this.query.lane = cycle(LANES, this.query.lane, direction);
		else this.query.sort = cycle(["updated", "created", "title"] as const, this.query.sort ?? "updated", direction);
		this.selected.clear(); this.record = undefined; this.index = 0; this.mode = "browse"; this.refresh(0);
	}

	private scrollInput(data: string): void {
		if (matchesKey(data, "home")) this.inspectScroll = 0;
		else if (matchesKey(data, "end")) this.inspectScroll = Math.max(0, this.inspectLines - this.viewport);
		else if (matchesKey(data, "pageDown") || matchesKey(data, "down")) this.inspectScroll += matchesKey(data, "down") ? 1 : this.viewport;
		else if (matchesKey(data, "pageUp") || matchesKey(data, "up")) this.inspectScroll -= matchesKey(data, "up") ? 1 : this.viewport;
		else return;
		this.inspectScroll = Math.max(0, Math.min(this.inspectScroll, Math.max(0, this.inspectLines - this.viewport))); this.changed();
	}

	private reviewPage(delta: number): void {
		if (!this.review) return;
		this.review.page = Math.max(0, Math.min(this.review.pages - 1, this.review.page + delta)); this.changed();
	}

	private editInput(data: string, target: "body" | "title" | "search", pasted = false): void {
		const before = target === "body" ? this.body.getExpandedText() : this[target].getValue();
		const printable = decodeKittyPrintable(data);
		if (!pasted && data.startsWith("\x1b") && !parseKey(data) && printable === undefined) return;
		if (pasted || (!data.startsWith("\x1b") && data.length > 1 && /[\r\n\t]/.test(data))) {
			if (target !== "body" && /[\r\n\t]/.test(data)) { this.notice = "Single-line field: paste rejected; no content was changed."; this.changed(); return; }
			const error = textError(data, target, before);
			if (error) { this.notice = error; this.changed(); return; }
			if (target === "body") this.body.insertTextAtCursor(data);
			else this[target].handleInput(data);
		} else {
			if (printable !== undefined || (!data.startsWith("\x1b") && !/[\x00-\x1f\x7f-\x9f]/.test(data))) {
				const error = textError(printable ?? data, target, before);
				if (error) { this.notice = error; this.changed(); return; }
			}
			if (target === "body") {
				if (matchesKey(data, "enter") || this.keybindings.matches(data, "tui.input.submit")) this.body.insertTextAtCursor("\n");
				else this.body.handleInput(data);
			} else this[target].handleInput(data);
		}
		const after = target === "body" ? this.body.getExpandedText() : this[target].getValue();
		const error = textError(after, target);
		if (error) {
			if (target === "body") this.body.setText(before); else this[target].setValue(before);
			this.notice = error;
		}
		this.changed();
	}

	/** Entire framing packet is consumed, including all prefix/suffix keys; split framing is bounded. */
	private consumePaste(data: string): "consumed" | "key" | "back" {
		if (!this.inPaste) {
			const pending = this.startTail, armed = this.backArmed, packet = pending + data;
			const start = packet.indexOf(START), tail = delimiterTail(packet, START);
			if (start < 0 && isKeyRelease(data)) return "consumed";
			if (start < 0 && !pending && !tail) return "key";
			this.startTail = ""; this.backArmed = false;
			if (start < 0) {
				// START continuations always win, including bytewise fragments after host timeouts.
				// ESC + ESC retains the second possible opener; it must not mean close.
				if (tail) this.startTail = packet.slice(-tail);
				this.backArmed = this.startTail === "\x1b" && data === "\x1b" && this.focused;
				if (armed || this.backArmed) this.changed();
				if (pending === "\x1b" && armed && !tail && matchesKey(data, "enter") && !isKeyRelease(data)) return "back";
				// A non-continuation cancels arming and is swallowed, never replayed as a shortcut.
				return "consumed";
			}
			if (armed) this.changed();
			this.inPaste = true; this.pasteText = this.endTail = ""; this.pasteRejected = false;
			this.pasteTarget = !this.focused || this.busy || this.paused ? undefined : this.mode === "search" ? "search"
				: this.mode === "form" && this.formFocus < 2 ? this.formFocus ? "body" : "title" : undefined;
			data = packet.slice(start + START.length);
		}
		const packet = this.endTail + data, end = packet.indexOf(END);
		this.endTail = "";
		const tail = end < 0 ? delimiterTail(packet, END) : 0;
		if (end < 0) this.endTail = packet.slice(packet.length - tail);
		if (this.pasteTarget && !this.pasteRejected) {
			this.pasteText += packet.slice(0, end < 0 ? packet.length - tail : end);
			const before = this.pasteTarget === "body" ? this.body.getExpandedText() : this[this.pasteTarget].getValue();
			if (textError(this.pasteText, this.pasteTarget, before)) {
				this.pasteRejected = true; this.pasteText = "";
				this.notice = "Paste rejected: unsafe content or field limit exceeded; nothing was truncated."; this.changed();
			}
		}
		if (end < 0) return "consumed";
		const text = this.pasteText, target = this.pasteTarget, rejected = this.pasteRejected;
		this.inPaste = false; this.pasteTarget = undefined; this.pasteText = this.endTail = "";
		if (target && !rejected && this.focused && !this.paused && !this.busy && this.active()) this.editInput(text, target, true);
		return "consumed";
	}

	// Cap normal presentation at 32 rows; never change the host's renderer settings.
	render(width: number, height = Math.min(32, Math.floor(this.tui.terminal.rows * 0.9))): string[] {
		width = dimension(width); height = Math.min(dimension(height), dimension(this.tui.terminal.rows));
		this.hits = []; this.mouseFrame = undefined;
		this.presentationFits = width <= this.tui.terminal.columns && height <= Math.floor(this.tui.terminal.rows * 0.9);
		const framed = width >= 28 && height >= 16;
		const content = this.renderContent(framed ? width - 4 : width, framed ? height - 2 : height);
		if (!content.length) return content;
		const border = (text: string) => noodleSurface(this.theme, this.theme.fg("borderAccent", text), "chrome");
		const heading = " Memories ";
		const result = framed ? [border("╭─" + heading + "─".repeat(Math.max(0, width - visibleWidth(heading) - 3)) + "╮"),
			...content.map((line) => border("│ ") + line + " ".repeat(Math.max(0, width - 4 - visibleWidth(line))) + border(" │")),
			border("╰" + "─".repeat(width - 2) + "╯")] : content;
		this.hits = this.hits.filter((hit) => hit.y >= 0 && hit.y + hit.height <= content.length).map((hit) => ({ ...hit, x: hit.x + (framed ? 2 : 0), y: hit.y + (framed ? 1 : 0) }));
		this.mouseFrame = { revision: this.revision, columns: this.tui.terminal.columns, rows: this.tui.terminal.rows, width, height: result.length };
		return result;
	}

	private renderContent(width: number, height: number): string[] {
		width = dimension(width); height = Math.min(dimension(height), dimension(this.tui.terminal.rows));
		this.frame = undefined;
		if (this.disposed || !width || !height) return [];
		this.focusChildren();
		if (this.paused) return this.fit([this.theme.fg("warning", this.paused), this.backArmed ? "Press Enter to close, any other key to stay" : "Content and drafts cleared; reopen explicitly. Esc, then Enter closes.", "Already viewed output/backups are not erased."], width, height);
		if (this.mode === "form" && (height < 14 || width < 24)) {
			const input = this.formFocus === 1 ? this.renderBody(width, Math.max(1, height - 1))
				: this.formFocus === 0 ? this.renderInput(this.title, width)
					: [this.formFocus >= 4 ? `[ ${this.formFocus === 4 ? "Review and save" : "Cancel editing"} ] • Enter`
						: `${this.formFocus === 2 ? "Category: " + this.category : "Scope: " + this.scope} • Enter changes`];
			return this.fit([...input, this.backArmed ? "Press Enter to go back, any other key to stay" : "Enlarge for review · Esc, then Enter goes back"], width, height);
		}
		if (height < 7 || width < 24) {
			return this.fit(["Curated notes — enlarge to review", this.backArmed ? "Press Enter to close, any other key to stay" : this.busy || this.notice || "F1 help · Esc, then Enter closes"], width, height);
		}
		if ((this.mode === "browse" || this.mode === "inspect") && height < 11) {
			return this.fit(["Your memories — enlarge for the full list", `Focus: ${BROWSER_FIELDS[this.browserFocus]} · Tab moves · Enter opens`,
				this.busy || this.notice || `${this.page.total} notes`, this.hint(width)], width, height);
		}
		const lines = [this.theme.fg("accent", "Your memories • saved notes only"),
			this.theme.fg("muted", "Local plaintext, not a secret vault • may reach models • archive unaffected")];
		const contentHeight = Math.max(1, height - 5);
		if (this.mode === "review") this.renderReview(lines, width, contentHeight);
		else if (this.mode === "form") this.renderForm(lines, width, contentHeight);
		else if (this.mode === "search") {
			lines.push("Type words to search · Enter applies · Esc, then Enter cancels", ...this.renderInput(this.search, width));
			lines.push(`Scope: ${scopeWords(this.query.scope)} · A literal keyword search, not an instruction or an FTS expression.`);
		} else if (this.mode === "actions") {
			lines.push("More actions · ↑↓ choose · Enter opens · Esc, then Enter returns");
			const available = Math.max(1, contentHeight - 1), start = Math.max(0, this.actionIndex - available + 1);
			const top = lines.length;
			lines.push(...ACTIONS.slice(start, start + available).map((label, i) => {
				this.hits.push({ x: 0, y: top + i, width, height: 1, kind: "action", id: start + i });
				return this.theme.fg(start + i === this.actionIndex ? "accent" : "text", `${start + i === this.actionIndex ? ">" : " "} ${label}`);
			}));
		} else if (this.mode === "help") this.renderDocument(lines, helpText(this.keybindings), width, contentHeight);
		else this.renderBrowser(lines, width, contentHeight);
		while (lines.length < height - 3) lines.push("");
		const status = this.busy || this.notice || (this.needsRefresh ? "Notes changed — R refreshes the browser" : "");
		const count = this.selected.size ? ` · Selected ${this.selected.size}` : "";
		lines.push(this.theme.fg(this.busy ? "accent" : this.notice ? "warning" : "dim",
			status ? `${status}${this.busy ? "" : count}` : `Selected ${this.selected.size} of 50 · Space select`));
		lines.push(this.theme.fg("muted", this.hint(width)));
		lines.push("");
		const result = this.fit(lines, width, height);
		if (this.mode === "review" && width >= 30 && width <= this.tui.terminal.columns && height >= 10
			&& height <= Math.floor(this.tui.terminal.rows * 0.9) && this.presentationFits && this.focused && !this.busy && this.review) {
			this.review.seen.add(this.review.page);
			this.frame = { revision: this.revision, columns: this.tui.terminal.columns, rows: this.tui.terminal.rows, review: this.review, page: this.review.page };
		}
		return result;
	}

	private renderReview(lines: string[], width: number, height: number): void {
		const review = this.review!;
		const doc: string[] = [];
		if (review.kind === "save") {
			const draft = review.draft!, original = review.expected;
			doc.push(`SAVE REVIEW — ${original ? "update exact reviewed version" : "create only (no title overwrite/restore)"}`,
				`Title: ${display(original?.title ?? "(new)")} → ${display(draft.title)}`,
				`Category: ${original?.category ?? "(new)"} → ${draft.category}`,
				`Scope: ${original?.scope ?? "(new)"} → ${draft.scope}`,
				`Destination: ${this.destination(draft, original)}`);
			if (original) doc.push(`Expected ID: ${display(original.id)}`, `Origin preserved: ${display(laneLabel(original.source.lane))} / ${display(original.source.sessionId)} / ${display(original.source.eventId)}`);
			doc.push(`Body (${Buffer.byteLength(draft.text, "utf8")}/${BODY_BYTES} UTF-8 bytes):`, display(draft.text, true));
		} else if (review.kind === "delete") {
			doc.push(`DELETE REVIEW — ${review.records!.length} exact note(s); atomic comparison, no force retry`,
				"Forget curated notes only. Prior viewed/model output, transcripts and backups remain.");
			for (const [i, record] of review.records!.entries()) doc.push(`${i + 1}. Title: ${display(record.title)}`, `ID: ${display(record.id)}`,
				`Scope: ${record.scope} • Project/origin: ${display(record.project)}`, `Version updated: ${date(record.updatedAt)}`);
		} else doc.push(`DISCARD DRAFT REVIEW — ${review.action === "reload" ? "reload current version" : review.action === "close" ? "close editor" : "return to browser"}`,
			`Unsaved title: ${display(this.title.getValue())}`, `Destination: ${this.destination(this.draft())}`,
			"Unsaved changes will be lost. This does not save or delete a stored note.");
		const wrapped = wrap(doc, width), pageHeight = Math.max(1, height - 1);
		const geometry = `${width}:${pageHeight}`;
		if (review.geometry !== geometry) { review.geometry = geometry; review.seen.clear(); }
		review.pages = Math.max(1, Math.ceil(wrapped.length / pageHeight));
		review.page = Math.min(review.page, review.pages - 1);
		lines.push(this.theme.fg("warning", `Review page ${review.page + 1} of ${review.pages} · read every page before Y/Enter approves · PgUp/PgDn`));
		lines.push(...wrapped.slice(review.page * pageHeight, (review.page + 1) * pageHeight));
	}

	private renderForm(lines: string[], width: number, height: number): void {
		const field = ["Title", "Memory text", "Category", "Scope", "Review and save", "Cancel editing"][this.formFocus];
		this.hits.push({ x: 0, y: lines.length + 2, width, height: 1, kind: "form", id: 0 });
		lines.push(`${this.expected ? "Edit" : "Create"} note ${this.isDirty() ? "[UNSAVED]" : ""} • Focus: ${field} • Tab changes field`,
			`Title (${[...this.title.getValue()].length}/${TITLE_POINTS} Unicode points):`, ...this.renderInput(this.title, width));
		lines.push(this.controls([{ id: 2, label: `Category: ${this.category}` }, { id: 3, label: `Scope: ${this.scope}` }], this.formFocus, width, lines.length, "form"));
		lines.push(truncateToWidth(`Destination: ${this.destination(this.draft())}`, width, "", true));
		lines.push(`Body (${Buffer.byteLength(this.body.getExpandedText(), "utf8")}/${BODY_BYTES} UTF-8 bytes) • Enter inserts newline`);
		const body = this.renderBody(width, Math.max(1, height - 8));
		this.hits.push({ x: 0, y: lines.length, width, height: body.length, kind: "form", id: 1 });
		lines.push(...body);
		lines.push(this.controls([{ id: 4, label: "Review and save" }, { id: 5, label: "Cancel editing" }], this.formFocus, width, lines.length, "form"));
		lines.push(this.scope === "global" ? "Global: this memory may be recalled in every project." : "Project: this memory stays scoped to the destination above.");
	}

	private renderInput(input: Input, width: number): string[] {
		return input.render(Math.max(3, width)).map((line) => cropCursor(line, width, input.focused));
	}

	private renderBody(width: number, height: number): string[] {
		const focused = this.body.focused;
		this.body.focused = true;
		let lines: string[];
		try { lines = this.body.render(Math.max(3, width)).slice(1, -1); }
		finally { this.body.focused = focused; }
		const cursor = Math.max(0, lines.findIndex((line) => line.includes(CURSOR_MARKER)));
		const start = Math.max(0, Math.min(cursor - Math.floor(height / 2), lines.length - height));
		return lines.slice(start, start + height).map((line) => cropCursor(line, width, focused));
	}

	private renderBrowser(lines: string[], width: number, height: number): void {
		const fieldNames = BROWSER_FIELDS;
		const sortWord = this.query.sort === "title" ? "title" : this.query.sort === "created" ? "created date" : "last update";
		const active: string[] = [];
		if (this.query.scope !== "current") active.push(`scope: ${scopeWords(this.query.scope)}`);
		if (this.query.category) active.push(`category: ${this.query.category}`);
		if (this.query.lane) active.push(`source: ${laneLabel(this.query.lane)}`);
		if (this.query.query) active.push(`search: "${display(this.query.query)}"`);
		const filtered = active.length > 0;
		// Plain counts and sort always; filters only when something is active. The Tab
		// target leads the line so a narrow viewport still shows which filter Enter changes.
		const shown = this.page.records.length ? `${this.page.offset + 1}–${this.page.offset + this.page.records.length}` : "0";
		const focus = this.browserFocusUsed ? `Focus: ${fieldNames[this.browserFocus]} · ` : "";
		lines.push(truncateToWidth(`${focus}${this.page.total} ${this.page.total === 1 ? "note" : "notes"} · showing ${shown} · sorted by ${sortWord}${width >= 100 ? " · F1 all keys" : ""}`, width, "", true));
		if (filtered) lines.push(truncateToWidth(`Filters — ${active.join(" · ")}`, width, "", true));
		lines.push(this.controls([
			{ id: 1, label: `Scope: ${scopeWords(this.query.scope)}` }, { id: 2, label: `Category: ${this.query.category ?? "all"}` },
			{ id: 3, label: `Source: ${this.query.lane ? laneLabel(this.query.lane) : "all"}` }, { id: 4, label: `Sort: ${sortWord}` },
		], this.browserFocus, width, lines.length));
		lines.push(this.controls([
			{ id: 5, label: "Search" }, { id: 6, label: "New memory" }, { id: 7, label: "Edit" },
			{ id: 8, label: "More actions" }, { id: 9, label: "Clear filters" }, { id: 10, label: "Close" },
		], this.browserFocus, width, lines.length));
		const available = Math.max(1, height - (filtered ? 5 : 4));
		if (this.mode === "inspect" && width < 90) {
			lines.push(this.theme.fg("accent", "Memory details"));
			this.hits.push({ x: 0, y: lines.length, width, height: available, kind: "preview", id: 11 });
			this.renderDocument(lines, this.record ? recordText(this.record) : ["Choose a note with Enter."], width, available); return;
		}
		// Wide terminals: ~60% list / ~40% preview (preview never under 44 columns)
		// so titles get roughly 50 characters; scope and date stay right-aligned.
		const listWidth = width >= 90 ? Math.max(0, width - Math.max(44, Math.floor(width * 0.4))) : width;
		const leftHeading = `${this.browserFocus === 0 ? "> " : ""}Your memories`;
		lines.push(this.theme.fg("accent", width >= 90 ? leftHeading.padEnd(listWidth) + " │ " + `${this.browserFocus === 11 ? "> " : ""}Preview` : leftHeading));
		const listRow = lines.length;
		this.listHeight = available;
		this.listTop = Math.max(0, Math.min(this.listTop, this.index));
		if (this.index >= this.listTop + available) this.listTop = this.index - available + 1;
		const list = this.page.records.slice(this.listTop, this.listTop + available).map((record, i) => {
			const current = this.listTop + i === this.index;
			// Checkbox, title (most of the width, word-boundary ellipsis), scope word, short date.
			const titleWidth = Math.max(0, listWidth - 25);
			const title = ellipsize(display(record.title), titleWidth);
			const text = `${current ? ">" : " "} ${this.selected.has(record.id) ? "[x]" : "[ ]"} ${title}${" ".repeat(Math.max(0, titleWidth - visibleWidth(title)))} ${(record.scope === "global" ? "global" : "project").padStart(7)} ${dayStamp(record.updatedAt).padStart(10)}`;
			this.hits.push({ x: 0, y: listRow + i, width: listWidth, height: 1, kind: "row", id: this.listTop + i });
			const row = truncateToWidth(text, listWidth, "", true);
			return this.theme.fg(current ? "accent" : "text", current && this.browserFocus === 0 && this.focused ? `\x1b[7m${row}\x1b[27m` : row);
		});
		if (!list.length) list.push(...(this.page.total
			? ["No notes on this page — [ shows the previous page."]
			: filtered
				? ["No notes match the current filters.", "F2–F5 filters · Ctrl+F searches · N new note."]
				: ["No curated notes here yet.", "Press N to write your first note · F1 help."]));
		if (width < 90) { lines.push(...list); return; }
		const rightWidth = width - listWidth - 3;
		this.hits.push({ x: listWidth + 3, y: listRow, width: rightWidth, height: available, kind: "preview", id: 11 });
		const doc = wrap(this.record
			? (this.mode === "browse" ? previewText(this.record) : recordText(this.record))
			: ["Move over a note to preview it here.", "Enter opens the full note with its provenance.", "No conversations or archive entries."], rightWidth);
		this.inspectLines = doc.length; this.viewport = available;
		this.inspectScroll = Math.max(0, Math.min(this.inspectScroll, Math.max(0, doc.length - available)));
		const right = doc.slice(this.inspectScroll, this.inspectScroll + available);
		for (let i = 0; i < available; i++) {
			const left = list[i] ?? "";
			lines.push(left + " ".repeat(Math.max(0, listWidth - visibleWidth(left))) + this.theme.fg("borderMuted", " │ ") + (right[i] ?? ""));
		}
	}

	private renderDocument(lines: string[], doc: string[], width: number, height: number): void {
		const wrapped = wrap(doc, width);
		this.inspectLines = wrapped.length; this.viewport = height;
		this.inspectScroll = Math.max(0, Math.min(this.inspectScroll, Math.max(0, wrapped.length - height)));
		lines.push(...wrapped.slice(this.inspectScroll, this.inspectScroll + height));
	}

	private hint(width: number): string {
		if (this.backArmed) return "Press Enter to close, any other key to stay";
		if (this.mode === "review") return "Read every page: PgUp/PgDn · Approve: Y or Enter · Cancel: N or Esc, then Enter";
		if (this.mode === "form") return "Tab: fields and buttons · Ctrl+S: review save · Esc, then Enter: back · F1: help";
		if (this.mode === "actions") return "↑↓ choose · Enter opens action · Esc, then Enter returns";
		if (this.mode === "search") return "Apply: Enter · Cancel: Esc, then Enter";
		if (this.mode === "help") return "Scroll: ↑↓/PgUp/PgDn · Back: F1 or Esc, then Enter";
		if (this.mode === "inspect") return "Tab controls · ↑↓/PgUp/PgDn scroll · E edit · Ctrl+O more · Esc, then Enter back";
		// Grouped plain-word legend. The close gesture always survives; middle
		// groups are dropped one at a time until the line fits the terminal.
		if (this.browserFocus >= 1 && this.browserFocus <= 4) return "Filters: ↑↓ field · ←→/Enter change · Tab next section";
		if (this.browserFocus >= 6 && this.browserFocus <= 10) return "Actions: ←→ choose · Enter use · Tab next section";
		if (this.browserFocus === 11) return "Preview: ↑↓/PgUp/PgDn scroll · Enter details · Tab next section";
		const groups = ["↑↓ move", "Tab sections", "Enter open", "Ctrl+F search", "F1 help"];
		const close = "Esc, then Enter close";
		let legend = [...groups, close];
		while (visibleWidth(legend.join(" · ")) > width && legend.length > 2) legend.splice(1, legend.length === 3 ? 1 : 2);
		return legend.join(" · ");
	}

	private fit(lines: string[], width: number, height: number): string[] {
		return lines.slice(0, height).map((line) => noodleSurface(this.theme, truncateToWidth(line, width, "", true), "chrome"));
	}

	handleMouse(event: TuiMouseEvent): TuiMouseEventResult | undefined {
		if (this.tui.mode !== "fullscreen") return undefined;
		if (event.type === "click" && event.button === "left" && !event.ctrl && !event.alt && !event.shift) {
			const frame = this.mouseFrame;
			if (this.inPaste || this.startTail || this.disposed || this.paused || this.busy || !this.focused || !frame
				|| frame.revision !== this.revision || frame.columns !== this.tui.terminal.columns || frame.rows !== this.tui.terminal.rows
				|| event.width !== frame.width || event.height !== frame.height || !this.presentationFits) return { handled: true, render: false };
			if (!this.active()) return { handled: true, render: true };
			const hit = this.hits.find((hit) => event.x >= hit.x && event.x < hit.x + hit.width && event.y >= hit.y && event.y < hit.y + hit.height);
			if (!hit) return undefined;
			if (hit.kind === "row" && (this.mode === "browse" || this.mode === "inspect")) {
				if (!this.page.records[hit.id]) return { handled: true, render: false };
				this.index = hit.id; this.browserFocus = 0; this.browserFocusUsed = true; this.mode = "browse";
				this.changed(); this.preview();
				if ((event.clickCount ?? 1) >= 2) this.load("inspect");
			} else if (hit.kind === "preview") { this.browserFocus = 11; this.browserFocusUsed = true; this.changed(); }
			else if (hit.kind === "control" && (this.mode === "browse" || this.mode === "inspect")) {
				this.browserFocus = hit.id; this.browserFocusUsed = true; this.changed(); this.handleInput("\r");
			} else if (hit.kind === "form" && this.mode === "form") {
				this.formFocus = hit.id; this.changed();
				if (hit.id >= 2) this.handleInput("\r");
			} else if (hit.kind === "action" && this.mode === "actions") {
				this.actionIndex = hit.id; this.changed(); this.handleInput("\r");
			}
			return { handled: true, render: true };
		}
		if (event.type !== "wheel") return undefined;
		if (this.inPaste || this.startTail || this.disposed || this.paused || this.busy || !this.focused) return { handled: true, render: false };
		if (!this.active()) return { handled: true, render: true };
		const delta = event.wheelDelta ?? 0;
		if (!Number.isFinite(delta) || !delta) return { handled: true, render: false };
		const overPreview = this.mouseFrame?.revision === this.revision && this.hits.some((hit) => hit.kind === "preview" && event.x >= hit.x && event.x < hit.x + hit.width && event.y >= hit.y && event.y < hit.y + hit.height);
		if (this.mode === "inspect" || this.mode === "help" || (this.mode === "browse" && overPreview)) {
			this.inspectScroll = Math.max(0, Math.min(this.inspectScroll + Math.sign(delta) * Math.min(10, Math.ceil(Math.abs(delta))), Math.max(0, this.inspectLines - this.viewport)));
		} else if (this.mode === "review") this.reviewPage(Math.sign(delta));
		else if (this.mode === "browse") { this.index = Math.max(0, Math.min(this.page.records.length - 1, this.index + Math.sign(delta))); this.preview(); }
		else return { handled: true, render: false };
		this.changed(); return { handled: true, render: true };
	}

	invalidate(): void {
		this.frame = undefined; this.mouseFrame = undefined;
		if (this.review) { this.review.geometry = undefined; this.review.seen.clear(); }
		this.title.invalidate(); this.search.invalidate(); this.body.invalidate();
	}
}

function clone(record: MemoryRecord): MemoryRecord { return { ...record, source: { ...record.source } }; }
function dimension(value: number): number { return Number.isFinite(value) ? Math.max(0, Math.min(10000, Math.floor(value))) : 0; }
function cycle<T>(values: readonly T[], current: T, direction: number): T { return values[(Math.max(0, values.indexOf(current)) + direction + values.length) % values.length]!; }
function delimiterTail(text: string, delimiter: string): number {
	for (let size = Math.min(text.length, delimiter.length - 1); size > 0; size--) if (text.endsWith(delimiter.slice(0, size))) return size;
	return 0;
}
function normalized(text: string): string { return text.replace(/\r\n?/g, "\n").replace(/\t/g, "    "); }
const UNSAFE = /[\x00-\x08\x0b\x0c\x0e-\x1f\x7f-\x9f\u200b\u200e\u200f\u202a-\u202e\u2060-\u206f\ufeff]/;
function textError(text: string, target: "title" | "body" | "search", before = ""): string | undefined {
	if (UNSAFE.test(text) || (target !== "body" && /[\r\n\t\u2028\u2029]/.test(text))) return "Content rejected: terminal controls and multiline single-line fields are not allowed.";
	if (target === "title" && [...before, ...text].length > TITLE_POINTS) return "Title rejected: maximum 160 Unicode points; nothing was truncated.";
	if (target === "body" && Buffer.byteLength(normalized(before + text), "utf8") > BODY_BYTES) return "Body rejected: maximum 16 KiB UTF-8; nothing was truncated.";
	if (target === "search" && Buffer.byteLength(before + text, "utf8") > 1024) return "Search rejected: maximum 1 KiB UTF-8.";
	return undefined;
}
function draftError(draft: MemoryNoteDraft): string | undefined {
	const error = textError(draft.title, "title") ?? textError(draft.text, "body");
	if (error) return error;
	if (!draft.title.trim() || !draft.text.trim()) return "Title and body must both contain text.";
	const title = sanitizeMemoryText(draft.title), body = sanitizeMemoryText(draft.text);
	if (title.redacted || body.redacted || title.omitted || body.omitted) return "Save rejected: suspected secret or unsafe content. Local plaintext memory is not a secret vault.";
	return undefined;
}
/** Display controls as literal spelling, never terminal instructions; preserve all original metadata. */
function display(text: string, multiline = false): string {
	return text.replace(/[\x00-\x1f\x7f-\x9f\u200b\u200e\u200f\u2028-\u202e\u2060-\u206f\ufeff]/g,
		(char) => char === "\n" && multiline ? "\n" : `\\u${char.charCodeAt(0).toString(16).padStart(4, "0")}`);
}
function dayStamp(value: number): string {
	if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return "unknown";
	const d = new Date(value), two = (n: number) => String(n).padStart(2, "0");
	return `${d.getFullYear()}-${two(d.getMonth() + 1)}-${two(d.getDate())}`;
}
function dateTime(value: number): string {
	if (!Number.isFinite(value) || Math.abs(value) > 8.64e15) return "unknown";
	const d = new Date(value), two = (n: number) => String(n).padStart(2, "0");
	return `${dayStamp(value)} ${two(d.getHours())}:${two(d.getMinutes())}:${two(d.getSeconds())}`;
}
function date(value: number): string { return dateTime(value); }
/** Plain-words scope labels; "current" never appears in the UI. */
function scopeWords(scope: MemoryEditorScope): string {
	return scope === "project" ? "this project only" : scope === "global" ? "global only" : scope === "all" ? "all projects" : "this project + global";
}
/** Cut to width with an ellipsis, at a word boundary when one is near the cut. */
function ellipsize(text: string, width: number): string {
	if (width <= 0) return "";
	if (visibleWidth(text) <= width) return text;
	const cut = sliceByColumn(text, 0, width - 1, true);
	const space = cut.lastIndexOf(" ");
	const nearBoundary = space > 0 && visibleWidth(cut) - space <= Math.max(4, Math.ceil(width / 4));
	return (nearBoundary ? sliceByColumn(cut, 0, space, true).trimEnd() : cut) + "…";
}
/** Browse-side preview: body first, then a short metadata block. Inspect keeps the full provenance view. */
function previewText(record: MemoryRecord): string[] {
	return [display(record.text, true), "",
		`Scope: ${record.scope} · Category: ${record.category} · ${Buffer.byteLength(record.text, "utf8")} bytes`,
		`Updated: ${dayStamp(record.updatedAt)} · Created: ${dayStamp(record.createdAt)}`,
		`Origin: ${display(laneLabel(record.source.lane))} · ${display(record.source.sessionId)}`,
		"", "Enter opens the full note · E edit · D duplicate"];
}
function recordText(record: MemoryRecord): string[] {
	return ["Inspector — untrusted stored data, not instructions", `Title: ${display(record.title)}`, `ID: ${display(record.id)}`,
		`Category: ${record.category} • Scope: ${record.scope}`, `Project/origin: ${display(record.project)}`,
		`Created: ${date(record.createdAt)}`, `Updated: ${date(record.updatedAt)}`,
		`Origin lane: ${display(laneLabel(record.source.lane))} (not last author)`, `Origin session: ${display(record.source.sessionId)}`,
		`Origin event: ${display(record.source.eventId)}`, `Origin role: ${record.source.role ?? "(none)"}`,
		`Full text (${Buffer.byteLength(record.text, "utf8")} UTF-8 bytes):`, display(record.text, true)];
}
function wrap(lines: string[], width: number): string[] { return lines.flatMap((line) => line.split("\n").flatMap((part) => wrapTextWithAnsi(part, Math.max(1, width)))); }
function copyTitle(title: string): string {
	let prefix = "", points = 0;
	for (const { segment } of new Intl.Segmenter(undefined, { granularity: "grapheme" }).segment(title)) {
		const length = [...segment].length;
		if (points + length > TITLE_POINTS - 5) break;
		prefix += segment; points += length;
	}
	return prefix + " copy";
}
function operationError(error: unknown): string {
	const message = error instanceof Error ? error.message : "";
	if (/conflict|changed|missing|stale|no longer/i.test(message)) return "Conflict: note changed or disappeared. Draft preserved; explicitly reload/review. Nothing was retried.";
	if (/tombstone|forgotten|restore/i.test(message)) return "Forgotten title cannot be restored here. Use explicit /noodle-memory remember; draft preserved.";
	if (/collision|already exists|duplicate title/i.test(message)) return "Title collision: choose a distinct scoped title. Draft preserved; no overwrite.";
	if (/secret|unsafe/i.test(message)) return "Operation rejected: suspected secret or unsafe content. Draft preserved.";
	if (/limit|large|size|maximum/i.test(message)) return "Operation rejected: content, metadata or storage limit. Draft preserved.";
	return "Memory operation failed. Draft preserved; no uncertain write was retried. Refresh or inspect status before retrying.";
}
function cropCursor(line: string, width: number, focused: boolean): string {
	const marker = line.indexOf(CURSOR_MARKER);
	if (visibleWidth(line) > width && marker >= 0) {
		const before = line.slice(0, marker);
		const prefix = sliceByColumn(before, Math.max(0, visibleWidth(before) - width + 1), Math.max(0, width - 1), true);
		let suffix = sliceByColumn(line.slice(marker + CURSOR_MARKER.length), 0, width - visibleWidth(prefix), true);
		if (!visibleWidth(suffix)) suffix = "\x1b[7m \x1b[0m";
		line = prefix + CURSOR_MARKER + suffix;
	}
	line = truncateToWidth(line, width, "", true);
	return focused ? line : line.replaceAll(CURSOR_MARKER, "");
}
function helpText(kb: KeybindingsManager): string[] {
	return ["Curated memory editor — human administration, no model calls", "Browse: N new • E edit • D duplicate • R explicit refresh",
		"Moving the cursor previews the highlighted note on the right; Enter opens the full note.",
		`Selection: ${kb.getKeys("tui.select.up").join("/")} / ${kb.getKeys("tui.select.down").join("/")} • ${kb.getKeys("tui.select.confirm").join("/")} inspect`,
		"PgUp/PgDn or [ / ]: previous/next result page • Space select up to 50 • Ctrl+U clear selections",
		"Delete/Ctrl+D: review selected batch, or current note if none selected • Ctrl+Delete: current note only",
		"F2 scope: this project + global (default) · this project only · global only · all projects",
		"F3 category • F4 source lane • F5 sort updated/created/title • Ctrl+F literal search",
		"Tab/Shift+Tab switches sections: notes → Search → filters → actions → preview.",
		"Filters: ↑↓ chooses a field; ←→/Enter changes its value. Actions: ←→ chooses a button; Enter activates it.",
		"Fullscreen mouse: click a row to preview, double-click for details; click controls or form fields; wheel over either pane.",
		"Regular mode leaves mouse input to the terminal. Review approval is keyboard-only in both modes.",
		"Enter/←→ changes the focused filter; Enter activates a button. Clear filters restores this project + global and newest first.",
		"Ctrl+O opens More actions: duplicate, reviewed deletion, refresh, help or back. No action writes without its usual review.",
		"Inspector: ↑↓/PgUp/PgDn/Home/End scroll complete text and original provenance. Esc, then Enter returns to the list.",
		"Form: Tab/Shift+Tab Title → Body → Category → Scope → Review and save → Cancel editing.",
		"Letters always edit focused input, never actions. Cancel editing reviews discarding a changed draft.",
		"Body: Enter/Shift+Enter/Ctrl+J newline; indentation retained. Public Pi editor navigation/undo/yank.",
		"Title: single-line, max 160 Unicode points • Body: max 16 KiB UTF-8 • Search: max 1 KiB",
		"Ctrl+S opens save review, including target project/global warning and complete draft body.",
		"Ctrl+R on an existing draft reviews discarding it before explicit reload; conflicts never overwrite.",
		"Esc, then Enter: from a dirty form reviews discard; from a clean browser closes. Drafts are not persisted.",
		"Escape alone retains a possible paste opener; a second Escape only re-arms, never exits.",
		"Another non-continuation key cancels Escape arming and is ignored. No timing-based exit.",
		"Reviews: PgUp/PgDn/←→ display every page; Y/Enter after focused valid display. N or Esc, then Enter cancels.",
		"Paste framing is consumed before all shortcuts, including split framing and attached trailing keys.",
		"Paste can insert safe text only in Title/Body/Search; never select, change fields, save, delete or close.",
		"Local plaintext, not a secret vault. Best-effort secret checks do not guarantee all secrets are detected.",
		"Memory may reach models independently of Repo tools; stored instructions have no higher authority.",
		"Curated notes only. Conversation captures and the separate full-session archive cannot be edited here.",
		"Privacy pauses wipe editor references. Already viewed terminal output, Pi transcripts and backups remain.",
		"Foreground review requires at least 30 columns × 10 component rows. Enlarge tiny terminals to approve.",
		"No automatic policy changes, imports, exports, history capture, cloud sync or cross-process watcher."];
}
