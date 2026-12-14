import type { ChatLabels } from "../labels";
import type { ContentBlock } from "./types";

export interface ComposerCapabilities {
	canSubmit: boolean;
	/** Whether drafts can be edited. Defaults to canSubmit; may stay true while the provider is busy. */
	canEdit?: boolean;
	/** The application currently has work that this user can stop. */
	canStop: boolean;
}

export interface SubmitCommand {
	conversationId: string;
	clientRequestId: string;
	text: string;
	blocks: ContentBlock[];
	/** Aborted on composer destruction so the application can cancel a pending submission. */
	signal: AbortSignal;
}

export interface InsertTextOptions {
	/** Start offset in the current draft to replace. Defaults to the input's selectionStart (or end). */
	start?: number;
	/** End offset in the current draft to replace. Defaults to the input's selectionEnd (or start). */
	end?: number;
	/** Resulting caret position. Defaults to the end of the inserted text. */
	cursor?: number;
	/** Whether to focus the input and move the caret. Defaults to true on fine-pointer devices. */
	focus?: boolean;
}

export interface ComposerContext {
	readonly container: HTMLElement;
	readonly form: HTMLFormElement;
	readonly input: HTMLTextAreaElement;
	readonly labels: Readonly<ChatLabels>;
	readonly conversationId: string;
	readonly canEdit: boolean;
	readonly hasContent: boolean;
	readonly isStopAction: boolean;
	/** Monotonic version incremented whenever the active conversation's draft text changes. */
	readonly textRevision: number;
	/** Call when plugin draft content changes, including asynchronous results. */
	changed(conversationId?: string): void;
	/** Refresh composer controls when extension UI state changes without editing the draft. */
	refresh(): void;
	/** Insert or replace text in the active draft, updating height, state and cursor. */
	insertText(text: string, options?: InsertTextOptions): void;
}

export interface ComposerExtension {
	/** Refreshes the extension UI when the composer state changes. */
	update?(): void;
	hasContent?(): boolean;
	isBlocked?(): boolean;
	/** Hide the built-in send/stop button while this extension owns the primary action slot. */
	hidesSendButton?(): boolean;
	/** Capture submitted blocks and clear only that captured draft on acceptance. */
	collect?(): { blocks: ContentBlock[]; accept(): void };
	destroy(): void;
}

export interface ComposerPlugin {
	name: string;
	mountComposer?: (context: ComposerContext) => ComposerExtension;
}
