import { createAudioContext, playCue } from "./audio-cues";

const DEFAULT_MAX_DURATION_SEC = 120;
const MIN_RECORDING_MS = 350;
const MIN_RECORDING_BYTES = 200;
const PREFERRED_MIME_TYPES = ["audio/webm;codecs=opus", "audio/webm", "audio/mp4", "audio/ogg;codecs=opus"];

export interface RecordedClip {
	blob: Blob;
	durationMs: number;
	autoStopped: boolean;
}

export interface VoiceRecorderCallbacks {
	canContinue(): boolean;
	onStarting(): void;
	onRecording(stream: MediaStream, audioCtx: AudioContext | null): void;
	onTick(elapsedSec: number, nearLimit: boolean): void;
	onStopping(): void;
	onComplete(clip: RecordedClip): void;
	onTooShort(): void;
	onCancelled(): void;
	onMicError(error: unknown): void;
	onUnsupported(): void;
	onInterrupted(): void;
	onStartFailed(): void;
}

export interface VoiceRecorderOptions {
	win: Window | undefined;
	maxDurationSec?: number;
	soundCues: boolean;
	callbacks: VoiceRecorderCallbacks;
}

interface RecordingSession {
	readonly chunks: Blob[];
	stream: MediaStream | null;
	recorder: MediaRecorder | null;
	audioCtx: AudioContext | null;
	startedAt: number;
	settled: boolean;
	finishing: boolean;
	trackCleanups: (() => void)[];
	cleanup?: () => void;
}

export class VoiceRecorder {
	private active: RecordingSession | null = null;
	private finishingSession: RecordingSession | null = null;
	private tickTimer: ReturnType<typeof setInterval> | undefined;
	private limitTimer: ReturnType<typeof setTimeout> | undefined;
	private cueCleanupTimer: ReturnType<typeof setTimeout> | undefined;
	private cueCleanup: (() => void) | null = null;
	private destroyed = false;

	constructor(private readonly options: VoiceRecorderOptions) {}

	async start(): Promise<void> {
		if (this.destroyed || this.active) return;
		this.flushCueCleanup();

		const session: RecordingSession = {
			chunks: [],
			stream: null,
			recorder: null,
			audioCtx: null,
			startedAt: 0,
			settled: false,
			finishing: false,
			trackCleanups: [],
		};
		this.active = session;

		// Unlock Web Audio synchronously inside the user gesture for iOS/iPadOS Safari.
		session.audioCtx = createAudioContext(this.options.win);
		if (session.audioCtx && session.audioCtx.state === "suspended") {
			void session.audioCtx.resume().catch(() => {});
		}

		this.options.callbacks.onStarting();

		let media: MediaStream;
		try {
			media = await navigator.mediaDevices.getUserMedia({
				audio: { echoCancellation: true, noiseSuppression: true, autoGainControl: true },
			});
		} catch (err) {
			if (this.destroyed || session.settled || this.active !== session) return;
			this.abortSession(session);
			this.options.callbacks.onMicError(err);
			return;
		}

		if (this.destroyed || session.settled || this.active !== session || !this.options.callbacks.canContinue()) {
			stopTracks(media);
			if (!this.destroyed && !session.settled && this.active === session) {
				this.abortSession(session);
				this.options.callbacks.onCancelled();
			}
			return;
		}

		const mimeType = pickMimeType();
		let rec: MediaRecorder;
		try {
			rec = mimeType ? new MediaRecorder(media, { mimeType }) : new MediaRecorder(media);
		} catch {
			stopTracks(media);
			this.abortSession(session);
			this.options.callbacks.onUnsupported();
			return;
		}

		session.stream = media;
		session.recorder = rec;

		const handleUnexpectedEnd = () => {
			if (this.destroyed || session.settled || session.finishing || this.active !== session) return;
			this.abortSession(session);
			this.options.callbacks.onInterrupted();
		};

		// Each session writes only into its own chunk buffer so late events cannot bleed across recordings.
		rec.ondataavailable = (event) => {
			if (event.data && event.data.size > 0) session.chunks.push(event.data);
		};
		rec.onerror = handleUnexpectedEnd;
		rec.onstop = handleUnexpectedEnd;

		for (const track of media.getTracks()) {
			if (track.readyState === "ended") {
				handleUnexpectedEnd();
				return;
			}
			if (typeof track.addEventListener === "function") {
				track.addEventListener("ended", handleUnexpectedEnd);
				session.trackCleanups.push(() => track.removeEventListener("ended", handleUnexpectedEnd));
			}
		}

		if (session.audioCtx && session.audioCtx.state !== "running") {
			await session.audioCtx.resume().catch(() => {});
			if (this.destroyed || session.settled || this.active !== session) return;
		}

		const cueMs = playCue(session.audioCtx, "start", this.options.soundCues);
		// Show active recording immediately alongside the short cue, then start
		// MediaRecorder right after the chime decays so it never enters the clip.
		session.startedAt = Date.now();
		this.options.callbacks.onRecording(media, session.audioCtx);

		if (cueMs > 0) {
			await new Promise((resolve) => setTimeout(resolve, cueMs));
			if (this.destroyed || session.settled || this.active !== session) return;
		}
		session.startedAt = Date.now();

		try {
			// Recording without timeslice produces one finalized container on stop,
			// which avoids fragmented headers across Safari MP4 and Chrome WebM.
			rec.start();
		} catch {
			this.abortSession(session);
			this.options.callbacks.onStartFailed();
			return;
		}

		const maxSec = Math.max(10, this.options.maxDurationSec ?? DEFAULT_MAX_DURATION_SEC);
		this.tickTimer = setInterval(() => {
			const elapsed = (Date.now() - session.startedAt) / 1000;
			this.options.callbacks.onTick(elapsed, maxSec - elapsed <= 15);
		}, 250);
		this.limitTimer = setTimeout(() => this.finish(true), maxSec * 1000);
	}

	finish(autoStopped = false): void {
		const session = this.active;
		if (!session || session.settled || session.finishing || !session.recorder) return;
		const rec = session.recorder;
		if (rec.state === "inactive") {
			this.abortSession(session);
			this.options.callbacks.onTooShort();
			return;
		}

		session.finishing = true;
		this.active = null;
		this.finishingSession = session;
		this.stopTimers();
		detachTrackListeners(session);
		this.options.callbacks.onStopping();

		const durationMs = Date.now() - session.startedAt;
		const mimeType = rec.mimeType || "audio/webm";
		// Detach stream & audio context so the stop chime plays synchronously
		// inside the click gesture before iOS/iPadOS tears down the audio route.
		const stopStream = session.stream;
		const stopCtx = session.audioCtx;
		session.stream = null;
		session.audioCtx = null;
		session.recorder = null;

		let cueMs = 0;
		let cleaned = false;
		const cleanup = () => {
			if (cleaned) return;
			cleaned = true;
			stopTracks(stopStream);
			closeAudioContext(stopCtx);
		};
		session.cleanup = cleanup;

		rec.onstop = () => {
			rec.ondataavailable = null;
			rec.onstop = null;
			rec.onerror = null;
			if (this.finishingSession === session) this.finishingSession = null;
			if (this.destroyed || session.settled) {
				cleanup();
				return;
			}
			session.settled = true;
			const blob = new Blob(session.chunks, { type: mimeType });
			session.chunks.length = 0;
			if (cueMs > 0) {
				this.cueCleanup = cleanup;
				this.cueCleanupTimer = setTimeout(() => this.flushCueCleanup(), cueMs);
			} else {
				cleanup();
			}
			if (durationMs < MIN_RECORDING_MS || blob.size < MIN_RECORDING_BYTES) {
				this.options.callbacks.onTooShort();
				return;
			}
			this.options.callbacks.onComplete({ blob, durationMs, autoStopped });
		};

		try {
			rec.stop();
			cueMs = playCue(stopCtx, "stop", this.options.soundCues);
		} catch {
			if (this.finishingSession === session) this.finishingSession = null;
			session.settled = true;
			session.chunks.length = 0;
			cleanup();
			this.options.callbacks.onTooShort();
		}
	}

	cancel(): void {
		if (this.active) this.abortSession(this.active);
		if (this.finishingSession) {
			const finishing = this.finishingSession;
			this.finishingSession = null;
			finishing.settled = true;
			finishing.cleanup?.();
		}
		this.stopTimers();
		this.flushCueCleanup();
	}

	destroy(): void {
		this.destroyed = true;
		this.cancel();
	}

	private abortSession(session: RecordingSession): void {
		session.settled = true;
		if (this.active === session) this.active = null;
		this.stopTimers();
		detachTrackListeners(session);
		if (session.recorder) {
			const rec = session.recorder;
			session.recorder = null;
			rec.ondataavailable = null;
			rec.onstop = null;
			rec.onerror = null;
			if (rec.state !== "inactive") {
				try {
					rec.stop();
				} catch {
					// Ignore recorder stop failures during cleanup.
				}
			}
		}
		stopTracks(session.stream);
		session.stream = null;
		closeAudioContext(session.audioCtx);
		session.audioCtx = null;
		session.chunks.length = 0;
		this.flushCueCleanup();
	}

	private stopTimers(): void {
		if (this.tickTimer !== undefined) {
			clearInterval(this.tickTimer);
			this.tickTimer = undefined;
		}
		if (this.limitTimer !== undefined) {
			clearTimeout(this.limitTimer);
			this.limitTimer = undefined;
		}
	}

	private flushCueCleanup(): void {
		if (this.cueCleanupTimer !== undefined) {
			clearTimeout(this.cueCleanupTimer);
			this.cueCleanupTimer = undefined;
		}
		if (this.cueCleanup) {
			const fn = this.cueCleanup;
			this.cueCleanup = null;
			fn();
		}
	}
}

function detachTrackListeners(session: RecordingSession): void {
	for (const cleanup of session.trackCleanups) cleanup();
	session.trackCleanups.length = 0;
}

function stopTracks(stream: MediaStream | null): void {
	if (!stream) return;
	for (const track of stream.getTracks()) track.stop();
}

function closeAudioContext(ctx: AudioContext | null): void {
	if (ctx) void ctx.close().catch(() => {});
}

function pickMimeType(): string {
	if (typeof MediaRecorder === "undefined" || typeof MediaRecorder.isTypeSupported !== "function") return "";
	return PREFERRED_MIME_TYPES.find((type) => MediaRecorder.isTypeSupported(type)) || "";
}
