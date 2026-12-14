import "./voice.css";
import type { ComposerContext, ComposerExtension, ComposerPlugin } from "../../core/composer-types";
import { el } from "../../utils/dom";
import { ICON_CLOSE, ICON_CONFIRM, ICON_MIC } from "../../utils/icons";
import { type RecordedClip, VoiceRecorder } from "./recorder";
import { WaveformMeter } from "./waveform";

export interface VoiceTranscribeInput {
	conversationId: string;
	audio: Blob;
	durationMs: number;
	signal: AbortSignal;
}

export interface VoiceInputLabels {
	voiceInput: string;
	cancelRecording: string;
	cancelTranscription: string;
	finishRecording: string;
	transcribing: string;
	maxDurationReached: string;
	emptyTranscription: string;
	microphonePermissionDenied: string;
	microphoneNotFound: string;
	microphoneBusy: string;
	microphoneUnavailable: string;
	recordingUnsupported: string;
	recordingInterrupted: string;
	recordingStartFailed: string;
}

export const defaultVoiceInputLabels: Readonly<VoiceInputLabels> = {
	voiceInput: "Voice input",
	cancelRecording: "Cancel recording",
	cancelTranscription: "Cancel transcription",
	finishRecording: "Finish dictation",
	transcribing: "Transcribing…",
	maxDurationReached: "Recording limit reached — transcribing…",
	emptyTranscription: "No speech detected.",
	microphonePermissionDenied: "Microphone access denied. Allow it in your browser settings.",
	microphoneNotFound: "No microphone found.",
	microphoneBusy: "Microphone is in use by another application.",
	microphoneUnavailable: "Could not access the microphone.",
	recordingUnsupported: "Audio recording is not supported in this browser.",
	recordingInterrupted: "Recording was interrupted. Please try again.",
	recordingStartFailed: "Could not start recording.",
};

export interface VoiceInputPluginConfig {
	/** Maximum recording duration in seconds (minimum 10). Default: 120. */
	maxDurationSec?: number;
	/** Transcribe recorded audio into text inserted into the active draft. */
	onTranscribe: (input: VoiceTranscribeInput) => Promise<string>;
	/** Surface status notices and microphone or recording errors. */
	onNotice?: (message: string, isError?: boolean) => void;
	/** Handle transcription failures. Falls back to onNotice when omitted. */
	onError?: (error: unknown) => void;
	/** Return false to yield Escape handling to an active modal or dialog. */
	canHandleEscape?: (event: KeyboardEvent) => boolean;
	/** Play synthesized start and stop cues via Web Audio API. Default: true. */
	soundCues?: boolean;
	/** Override default UI labels and error messages. */
	labels?: Partial<VoiceInputLabels>;
}

type VoiceState = "idle" | "starting" | "recording" | "transcribing";

export function voiceSupported(): boolean {
	return (
		typeof MediaRecorder !== "undefined" &&
		typeof navigator !== "undefined" &&
		Boolean(navigator.mediaDevices?.getUserMedia)
	);
}

/** Pure text merge for inserting dictated text at the cursor with natural spacing. */
export function mergeDictation(
	current: string,
	start: number,
	end: number,
	dictated: string,
): { value: string; cursor: number } {
	const clean = dictated.trim();
	if (!clean) return { value: current, cursor: end };
	const s = Math.max(0, Math.min(start, current.length));
	const e = Math.max(s, Math.min(end, current.length));
	const before = current.slice(0, s);
	const after = current.slice(e);
	const needLead = before.length > 0 && !/\s$/.test(before);
	const needTrail = after.length > 0 && !/^[\s.,!?;:)\]}]/.test(after);
	const inserted = `${needLead ? " " : ""}${clean}${needTrail ? " " : ""}`;
	const value = before + inserted + after;
	const cursor = before.length + inserted.length - (needTrail ? 1 : 0);
	return { value, cursor };
}

export function VoiceInputPlugin(config: VoiceInputPluginConfig): ComposerPlugin {
	const labels: Readonly<VoiceInputLabels> = config.labels
		? { ...defaultVoiceInputLabels, ...config.labels }
		: defaultVoiceInputLabels;
	const cuesEnabled = config.soundCues !== false;

	return {
		name: "voice-input",
		mountComposer(context: ComposerContext): ComposerExtension {
			if (!voiceSupported()) {
				return { destroy() {} };
			}

			const { form, input } = context;
			const doc = form.ownerDocument;
			const win = doc.defaultView ?? (typeof window !== "undefined" ? window : undefined);
			let state: VoiceState = "idle";
			let destroyed = false;
			let activeConversation = context.conversationId;
			let startSelection: { start: number; end: number } | null = null;
			let startText = "";
			let startTextRevision = 0;
			let savedPlaceholder: string | null = null;
			let lockedInput = false;
			let recordingStartedEmpty = false;
			let requestAbort: AbortController | null = null;
			let transcriptionToken = 0;

			const micBtn = el("button", "mur-form-icon-btn mur-voice-btn", {
				type: "button",
				innerHTML: ICON_MIC,
				title: labels.voiceInput,
			});
			micBtn.setAttribute("aria-label", labels.voiceInput);

			const cancelBtn = el("button", "mur-form-icon-btn mur-voice-cancel-btn", {
				type: "button",
				innerHTML: ICON_CLOSE,
				title: labels.cancelRecording,
			});
			cancelBtn.setAttribute("aria-label", labels.cancelRecording);

			const waveCanvas = el("canvas", "mur-voice-wave");
			waveCanvas.setAttribute("aria-hidden", "true");
			const timerEl = el("span", "mur-voice-timer", { textContent: "0:00" });
			const live = el("div", "mur-voice-live", null, [waveCanvas, timerEl]);

			const doneBtn = el("button", "mur-form-icon-btn mur-voice-done-btn", {
				type: "button",
				innerHTML: ICON_CONFIRM,
				title: labels.finishRecording,
			});
			doneBtn.setAttribute("aria-label", labels.finishRecording);

			const busyBtn = el(
				"button",
				"mur-form-icon-btn mur-voice-busy-btn",
				{
					type: "button",
					disabled: true,
					hidden: true,
					title: labels.transcribing,
				},
				[el("span", "mur-voice-spinner")],
			);
			busyBtn.setAttribute("aria-label", labels.transcribing);

			const controls = el("div", "mur-voice-controls", { hidden: true }, [cancelBtn, live, doneBtn, busyBtn]);

			const sendAnchor = findSendAnchor(form);
			if (sendAnchor) sendAnchor.before(micBtn, controls);
			else form.append(micBtn, controls);

			const waveform = new WaveformMeter(waveCanvas, win);

			const syncUI = () => {
				if (destroyed) return;
				const idle = state === "idle";
				const starting = state === "starting";
				const recording = state === "recording";
				const activeRec = starting || recording;
				const transcribing = state === "transcribing";
				if (activeRec && recordingStartedEmpty && /\S/.test(input.value)) {
					recordingStartedEmpty = false;
				}
				const replacesSend = idle && !context.hasContent && !context.isStopAction;

				form.classList.toggle("mur-voice-recording", activeRec);
				form.classList.toggle("mur-voice-starting", starting);
				form.classList.toggle("mur-voice-recording-empty", activeRec && recordingStartedEmpty);
				form.classList.toggle("mur-voice-transcribing", transcribing);

				const shouldLock = activeRec || transcribing;
				if (shouldLock) {
					lockedInput = true;
					input.readOnly = true;
				} else if (lockedInput) {
					lockedInput = false;
					input.readOnly = !context.canEdit;
				}

				if (transcribing) {
					if (savedPlaceholder === null) {
						savedPlaceholder = input.placeholder;
						input.placeholder = labels.transcribing;
					}
				} else if (savedPlaceholder !== null) {
					if (input.placeholder === labels.transcribing) input.placeholder = savedPlaceholder;
					savedPlaceholder = null;
				}

				micBtn.hidden = !idle;
				micBtn.classList.toggle("mur-voice-btn-primary", replacesSend);
				micBtn.disabled = !context.canEdit;

				controls.hidden = idle;
				live.hidden = !activeRec;
				doneBtn.hidden = !activeRec;
				doneBtn.disabled = starting;
				busyBtn.hidden = !transcribing;
				const cancelLabel = transcribing ? labels.cancelTranscription : labels.cancelRecording;
				cancelBtn.setAttribute("aria-label", cancelLabel);
				cancelBtn.title = cancelLabel;
			};

			const setState = (next: VoiceState) => {
				if (state === next) {
					syncUI();
					return;
				}
				state = next;
				syncUI();
				if (!destroyed) context.refresh();
			};

			const resetLiveUI = () => {
				waveform.stop();
				timerEl.classList.remove("mur-voice-near-limit");
			};

			const runTranscription = async (clip: RecordedClip) => {
				const token = ++transcriptionToken;
				const conversationId = activeConversation;
				const abort = new AbortController();
				requestAbort = abort;
				setState("transcribing");
				try {
					const text = await config.onTranscribe({
						conversationId,
						audio: clip.blob,
						durationMs: clip.durationMs,
						signal: abort.signal,
					});
					if (destroyed || token !== transcriptionToken || abort.signal.aborted) return;
					if (context.conversationId !== conversationId || !context.canEdit) {
						setState("idle");
						return;
					}
					const clean = text.trim();
					if (!clean) {
						config.onNotice?.(labels.emptyTranscription);
						setState("idle");
						return;
					}
					const current = input.value;
					const draftUnchanged = context.textRevision === startTextRevision && current === startText;
					const sel =
						draftUnchanged && startSelection ? startSelection : { start: current.length, end: current.length };
					const merged = mergeDictation(current, sel.start, sel.end, clean);
					state = "idle";
					context.insertText(merged.value, { start: 0, end: current.length, cursor: merged.cursor });
				} catch (err) {
					if (destroyed || token !== transcriptionToken || abort.signal.aborted) return;
					setState("idle");
					if (config.onError) config.onError(err);
					else config.onNotice?.(err instanceof Error ? err.message : String(err), true);
				} finally {
					if (requestAbort === abort) requestAbort = null;
				}
			};

			const recorder = new VoiceRecorder({
				win,
				maxDurationSec: config.maxDurationSec,
				soundCues: cuesEnabled,
				callbacks: {
					canContinue: () => !destroyed && context.canEdit && context.conversationId === activeConversation,
					onStarting() {
						timerEl.textContent = "0:00";
						timerEl.classList.remove("mur-voice-near-limit");
						setState("starting");
						waveform.reset();
					},
					onRecording(stream, audioCtx) {
						setState("recording");
						waveform.start(stream, audioCtx);
					},
					onTick(elapsedSec, nearLimit) {
						timerEl.textContent = formatTimer(elapsedSec);
						timerEl.classList.toggle("mur-voice-near-limit", nearLimit);
					},
					onStopping() {
						resetLiveUI();
					},
					onComplete(clip) {
						if (clip.autoStopped) config.onNotice?.(labels.maxDurationReached);
						void runTranscription(clip);
					},
					onTooShort() {
						resetLiveUI();
						setState("idle");
					},
					onCancelled() {
						resetLiveUI();
						setState("idle");
					},
					onMicError(error) {
						resetLiveUI();
						setState("idle");
						config.onNotice?.(microphoneError(error, labels), true);
					},
					onUnsupported() {
						resetLiveUI();
						setState("idle");
						config.onNotice?.(labels.recordingUnsupported, true);
					},
					onInterrupted() {
						resetLiveUI();
						setState("idle");
						config.onNotice?.(labels.recordingInterrupted, true);
					},
					onStartFailed() {
						resetLiveUI();
						setState("idle");
						config.onNotice?.(labels.recordingStartFailed, true);
					},
				},
			});

			const cancelActive = () => {
				transcriptionToken++;
				if (requestAbort) {
					requestAbort.abort();
					requestAbort = null;
				}
				recorder.cancel();
				resetLiveUI();
				if (state !== "idle") {
					if (destroyed) state = "idle";
					else setState("idle");
				}
			};

			const startRecording = () => {
				if (destroyed || state !== "idle" || !context.canEdit) return;
				activeConversation = context.conversationId;
				startSelection = {
					start: input.selectionStart ?? input.value.length,
					end: input.selectionEnd ?? input.value.length,
				};
				startText = input.value;
				startTextRevision = context.textRevision;
				recordingStartedEmpty = !/\S/.test(input.value);
				void recorder.start();
			};

			const onKeydown = (event: KeyboardEvent) => {
				if (event.key !== "Escape" || event.defaultPrevented || state === "idle") return;
				if (config.canHandleEscape && !config.canHandleEscape(event)) return;
				event.preventDefault();
				cancelActive();
			};

			micBtn.addEventListener("click", startRecording);
			doneBtn.addEventListener("click", () => recorder.finish(false));
			cancelBtn.addEventListener("click", cancelActive);
			doc.addEventListener("keydown", onKeydown);

			syncUI();

			return {
				isBlocked: () => state !== "idle",
				hidesSendButton: () => state !== "idle" || (!context.hasContent && !context.isStopAction),
				update() {
					if (context.conversationId !== activeConversation && state !== "idle") {
						cancelActive();
					}
					if (!context.canEdit && (state === "starting" || state === "recording")) {
						cancelActive();
					}
					activeConversation = context.conversationId;
					syncUI();
				},
				destroy() {
					destroyed = true;
					transcriptionToken++;
					if (requestAbort) {
						requestAbort.abort();
						requestAbort = null;
					}
					recorder.destroy();
					resetLiveUI();
					state = "idle";
					doc.removeEventListener("keydown", onKeydown);
					if (savedPlaceholder !== null && input.placeholder === labels.transcribing) {
						input.placeholder = savedPlaceholder;
					}
					savedPlaceholder = null;
					if (lockedInput) {
						lockedInput = false;
						input.readOnly = !context.canEdit;
					}
					form.classList.remove(
						"mur-voice-recording",
						"mur-voice-starting",
						"mur-voice-recording-empty",
						"mur-voice-transcribing",
					);
					micBtn.remove();
					controls.remove();
				},
			};
		},
	};
}

function findSendAnchor(form: HTMLFormElement): HTMLElement | null {
	let node = form.querySelector<HTMLElement>(".mur-send-btn");
	while (node?.parentElement && node.parentElement !== form) {
		node = node.parentElement;
	}
	return node;
}

function formatTimer(seconds: number): string {
	const s = Math.max(0, Math.floor(seconds));
	return `${Math.floor(s / 60)}:${String(s % 60).padStart(2, "0")}`;
}

function microphoneError(err: unknown, labels: Readonly<VoiceInputLabels>): string {
	const name = typeof err === "object" && err !== null && "name" in err && typeof err.name === "string" ? err.name : "";
	if (name === "NotAllowedError" || name === "PermissionDeniedError" || name === "SecurityError") {
		return labels.microphonePermissionDenied;
	}
	if (name === "NotFoundError" || name === "DevicesNotFoundError") {
		return labels.microphoneNotFound;
	}
	if (name === "NotReadableError" || name === "TrackStartError") {
		return labels.microphoneBusy;
	}
	return labels.microphoneUnavailable;
}
