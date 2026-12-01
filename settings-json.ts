/** JSON.parse reviver for settings being rewritten, not for runtime policy reads. */
export function preserveSettingsNumber(_key: string, value: unknown, context?: { source?: string }): unknown {
	if (typeof value !== "number") return value;
	if (!context?.source) throw new Error("Cannot preserve a settings number.");
	return (JSON as JSON & { rawJSON(source: string): object }).rawJSON(context.source);
}
