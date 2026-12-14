import assert from "node:assert/strict";
import { after, type TestContext, test } from "node:test";
import { JSDOM } from "jsdom";
import { Composer } from "../../components/composer";
import type { SubmitCommand } from "../../core/composer-types";
import { AttachmentPlugin } from "../attachment/attachment-plugin";
import {
	mergeDictation,
	VoiceInputPlugin,
	type VoiceInputPluginConfig,
	type VoiceTranscribeInput,
	voiceSupported,
} from "./voice-plugin";

const dom = new JSDOM();
after(() => dom.window.close());

interface MockTrack {
	stopped: boolean;
	readyState: "live" | "ended";
	stop(): void;
	addEventListener(type: string, listener: () => void): void;
	removeEventListener(type: string, listener: () => void): void;
	triggerEnded(): void;
}

class MockMediaStream {
	readonly tracks: MockTrack[];
	constructor() {
		const listeners = new Set<() => void>();
		const track: MockTrack = {
			stopped: false,
			readyState: "live",
			stop() {
				track.stopped = true;
				track.readyState = "ended";
			},
			addEventListener(type, listener) {
				if (type === "ended") listeners.add(listener);
			},
			removeEventListener(type, listener) {
				if (type === "ended") listeners.delete(listener);
			},
			triggerEnded() {
				track.readyState = "ended";
				for (const listener of [...listeners]) listener();
			},
		};
		this.tracks = [track];
	}
	getTracks() {
		return this.tracks;
	}
}

class MockMediaRecorder {
	static instances: MockMediaRecorder[] = [];
	static supportedTypes = new Set(["audio/webm;codecs=opus", "audio/webm"]);
	static throwOnConstruct = false;
	static throwOnStart = false;
	static chunkSize = 512;
	static nextPayloadByte = 1;
	static manualStop = false;

	static isTypeSupported(type: string): boolean {
		return MockMediaRecorder.supportedTypes.has(type);
	}

	readonly stream: MockMediaStream;
	readonly mimeType: string;
	readonly payloadByte: number;
	state: "inactive" | "recording" | "paused" = "inactive";
	startCalls: unknown[][] = [];
	ondataavailable: ((event: { data: Blob }) => void) | null = null;
	onstop: (() => void) | null = null;
	onerror: ((event: Event) => void) | null = null;

	constructor(stream: MockMediaStream, options?: { mimeType?: string }) {
		if (MockMediaRecorder.throwOnConstruct) throw new Error("Unsupported MediaRecorder");
		this.stream = stream;
		this.mimeType = options?.mimeType || "audio/webm";
		this.payloadByte = MockMediaRecorder.nextPayloadByte;
		MockMediaRecorder.instances.push(this);
	}

	start(...args: unknown[]): void {
		this.startCalls.push(args);
		if (MockMediaRecorder.throwOnStart) throw new Error("Failed to start");
		this.state = "recording";
	}

	stop(): void {
		if (this.state === "inactive") return;
		this.state = "inactive";
		if (MockMediaRecorder.manualStop) return;
		const size = MockMediaRecorder.chunkSize;
		const byte = this.payloadByte;
		queueMicrotask(() => {
			if (size > 0) this.emitData(byte, size);
			this.onstop?.();
		});
	}

	emitData(byte = this.payloadByte, size = MockMediaRecorder.chunkSize): void {
		this.ondataavailable?.({ data: new Blob([new Uint8Array(size).fill(byte)], { type: this.mimeType }) });
	}

	emitStop(): void {
		this.state = "inactive";
		this.onstop?.();
	}

	triggerError(): void {
		this.onerror?.(new dom.window.Event("error"));
	}
}

class MockAudioContext {
	static instances: MockAudioContext[] = [];
	state: "suspended" | "running" | "closed" = "suspended";
	currentTime = 0;
	resumeCalls = 0;
	closeCalls = 0;
	oscillatorStarts = 0;
	destination = {};

	constructor() {
		MockAudioContext.instances.push(this);
	}

	resume(): Promise<void> {
		this.resumeCalls++;
		if (this.state === "suspended") this.state = "running";
		return Promise.resolve();
	}

	close(): Promise<void> {
		this.closeCalls++;
		this.state = "closed";
		return Promise.resolve();
	}

	createOscillator() {
		return {
			type: "sine",
			frequency: { setValueAtTime() {} },
			connect() {},
			start: () => {
				this.oscillatorStarts++;
			},
			stop() {},
		};
	}

	createGain() {
		return {
			gain: { setValueAtTime() {}, linearRampToValueAtTime() {}, exponentialRampToValueAtTime() {} },
			connect() {},
		};
	}

	createMediaStreamSource() {
		return { connect() {} };
	}

	createAnalyser() {
		return {
			fftSize: 256,
			smoothingTimeConstant: 0.55,
			frequencyBinCount: 128,
			getByteTimeDomainData(buf: Uint8Array) {
				buf.fill(128);
			},
			disconnect() {},
		};
	}
}

async function flush(ticks = 4): Promise<void> {
	for (let i = 0; i < ticks; i++) {
		await new Promise((resolve) => setTimeout(resolve, 0));
	}
}

function mockRecordingTimers(t: TestContext) {
	const entries: { callback: () => void; delay: number; isInterval: boolean; cleared: boolean }[] = [];
	const origSetTimeout = globalThis.setTimeout;
	const origClearTimeout = globalThis.clearTimeout;

	t.mock.method(globalThis, "setInterval", (callback: () => void, delay = 0) => {
		const entry = { callback, delay, isInterval: true, cleared: false };
		entries.push(entry);
		return entry as unknown as ReturnType<typeof setInterval>;
	});
	t.mock.method(globalThis, "clearInterval", (handle: unknown) => {
		const entry = entries.find((item) => item === handle);
		if (entry) entry.cleared = true;
	});
	t.mock.method(globalThis, "setTimeout", ((callback: () => void, delay = 0) => {
		if (delay >= 1000) {
			const entry = { callback, delay, isInterval: false, cleared: false };
			entries.push(entry);
			return entry as unknown as ReturnType<typeof setTimeout>;
		}
		return origSetTimeout(callback, delay);
	}) as typeof setTimeout);
	t.mock.method(globalThis, "clearTimeout", (handle: unknown) => {
		const entry = entries.find((item) => item === handle);
		if (entry) entry.cleared = true;
		else origClearTimeout(handle as ReturnType<typeof setTimeout>);
	});

	return {
		active: () => entries.filter((entry) => !entry.cleared),
		find: (predicate: (entry: (typeof entries)[number]) => boolean) =>
			entries.find((entry) => !entry.cleared && predicate(entry)),
	};
}

interface SetupOptions {
	voice?: Partial<VoiceInputPluginConfig>;
	withAttachments?: boolean;
	withStop?: boolean;
	finePointer?: boolean;
	adoptedFormHtml?: string;
	getUserMedia?: () => Promise<MockMediaStream>;
	installMedia?: boolean;
	// biome-ignore lint/suspicious/noConfusingVoidType: Matches ComposerConfig.onSubmit.
	onSubmit?: (command: SubmitCommand) => boolean | void | Promise<boolean | void>;
}

function setup(t: TestContext, options: SetupOptions = {}) {
	MockMediaRecorder.instances = [];
	MockMediaRecorder.throwOnConstruct = false;
	MockMediaRecorder.throwOnStart = false;
	MockMediaRecorder.chunkSize = 512;
	MockMediaRecorder.nextPayloadByte = 1;
	MockMediaRecorder.manualStop = false;
	MockAudioContext.instances = [];

	let now = 10_000;
	t.mock.method(Date, "now", () => now);

	const streams: MockMediaStream[] = [];
	const finePointer = options.finePointer ?? true;
	Object.defineProperty(dom.window, "matchMedia", {
		value: (query: string) =>
			({
				matches: query.includes("pointer: fine") ? finePointer : false,
				media: query,
				onchange: null,
				addEventListener() {},
				removeEventListener() {},
				addListener() {},
				removeListener() {},
				dispatchEvent: () => false,
			}) as MediaQueryList,
		configurable: true,
		writable: true,
	});

	const getUserMedia =
		options.getUserMedia ??
		(async () => {
			const s = new MockMediaStream();
			streams.push(s);
			return s;
		});
	const installMedia = options.installMedia ?? true;

	const globals: Record<string, unknown> = {
		window: dom.window,
		document: dom.window.document,
		navigator: installMedia ? { mediaDevices: { getUserMedia } } : {},
		MediaRecorder: installMedia ? MockMediaRecorder : undefined,
		AudioContext: MockAudioContext,
		CSS: { supports: () => false },
		requestAnimationFrame: (cb: FrameRequestCallback) => setTimeout(() => cb(now), 16),
		cancelAnimationFrame: (id: number) => clearTimeout(id),
	};
	const old = new Map(Object.keys(globals).map((key) => [key, Object.getOwnPropertyDescriptor(globalThis, key)]));
	for (const [key, value] of Object.entries(globals)) {
		Object.defineProperty(globalThis, key, { value, configurable: true, writable: true });
	}
	Object.defineProperty(dom.window, "AudioContext", { value: MockAudioContext, configurable: true, writable: true });

	dom.window.document.body.innerHTML = options.adoptedFormHtml
		? `<div id="host">${options.adoptedFormHtml}</div>`
		: '<div id="host"></div>';
	const host = document.getElementById("host")!;

	const notices: { message: string; isError?: boolean }[] = [];
	const errors: unknown[] = [];
	const transcriptions: VoiceTranscribeInput[] = [];
	const submissions: SubmitCommand[] = [];

	const attachments = options.withAttachments
		? AttachmentPlugin({
				onAttach: ({ file }) => ({
					id: file.name,
					type: "file",
					name: file.name,
					mimeType: file.type || "text/plain",
					data: "data",
				}),
			})
		: undefined;

	const voicePlugin = VoiceInputPlugin({
		soundCues: false,
		onTranscribe: async (input) => {
			transcriptions.push(input);
			return "Dictated message";
		},
		onNotice: (message, isError) => notices.push({ message, isError }),
		onError: (error) => errors.push(error),
		...options.voice,
	});

	const composer = new Composer({
		container: host,
		form: options.adoptedFormHtml ? host.querySelector<HTMLFormElement>("form")! : undefined,
		plugins: [...(attachments ? [attachments] : []), voicePlugin],
		onSubmit: (command) => {
			submissions.push(command);
			return options.onSubmit?.(command);
		},
		onStop: options.withStop ? () => {} : undefined,
	});
	composer.setConversation("chat-1");

	t.after(() => {
		composer.destroy();
		for (const [key, descriptor] of old) {
			if (descriptor) Object.defineProperty(globalThis, key, descriptor);
			else Reflect.deleteProperty(globalThis, key);
		}
	});

	const micBtn = () => host.querySelector<HTMLButtonElement>(".mur-voice-btn");
	const doneBtn = () => host.querySelector<HTMLButtonElement>(".mur-voice-done-btn")!;

	return {
		host,
		composer,
		attachments,
		notices,
		errors,
		transcriptions,
		submissions,
		streams,
		advance: (ms: number) => {
			now += ms;
		},
		form: () => host.querySelector<HTMLFormElement>(".mur-chat-form")!,
		input: () => host.querySelector<HTMLTextAreaElement>(".mur-chat-input")!,
		sendBtn: () => host.querySelector<HTMLButtonElement>(".mur-send-btn")!,
		micBtn,
		doneBtn,
		cancelBtn: () => host.querySelector<HTMLButtonElement>(".mur-voice-cancel-btn")!,
		busyBtn: () => host.querySelector<HTMLButtonElement>(".mur-voice-busy-btn")!,
		controls: () => host.querySelector<HTMLElement>(".mur-voice-controls")!,
		timer: () => host.querySelector<HTMLElement>(".mur-voice-timer")!,
		async startRecording() {
			micBtn()!.click();
			await flush();
		},
		async finishRecording(durationMs = 500) {
			now += durationMs;
			doneBtn().click();
			await flush();
		},
	};
}

test("mergeDictation inserts text with natural spacing and accurate cursor", () => {
	assert.deepEqual(mergeDictation("", 0, 0, "  hello world  "), { value: "hello world", cursor: 11 });
	assert.deepEqual(mergeDictation("Hello", 5, 5, "world"), { value: "Hello world", cursor: 11 });
	assert.deepEqual(mergeDictation("Hello ", 6, 6, "world"), { value: "Hello world", cursor: 11 });
	assert.deepEqual(mergeDictation("HelloWorld", 5, 5, "big"), { value: "Hello big World", cursor: 9 });
	assert.deepEqual(mergeDictation("Hello, world", 5, 5, "there"), { value: "Hello there, world", cursor: 11 });
	assert.deepEqual(mergeDictation("one two three", 4, 7, "TWO"), { value: "one TWO three", cursor: 7 });
	assert.deepEqual(mergeDictation("existing", 2, 4, "   "), { value: "existing", cursor: 4 });
	assert.deepEqual(mergeDictation("abc", -5, 99, "xyz"), { value: "xyz", cursor: 3 });
});

test("degrades gracefully without MediaRecorder and switches primary mic slot across composer states", async (t) => {
	const unsupported = setup(t, { installMedia: false });
	assert.equal(voiceSupported(), false);
	assert.equal(unsupported.micBtn(), null);
	assert.equal(unsupported.sendBtn().hidden, false);
	unsupported.composer.destroy();

	const { composer, input, sendBtn, micBtn, attachments } = setup(t, { withAttachments: true, withStop: true });
	assert.equal(voiceSupported(), true);

	const mic = micBtn()!;
	assert.equal(mic.hidden, false);
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), true);
	assert.equal(sendBtn().hidden, true);

	// Typing reveals Send and shifts mic left; clearing restores primary mic.
	input().value = "Hello";
	input().dispatchEvent(new dom.window.Event("input"));
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), false);
	assert.equal(sendBtn().hidden, false);
	assert.equal(sendBtn().disabled, false);

	input().value = "";
	input().dispatchEvent(new dom.window.Event("input"));
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), true);
	assert.equal(sendBtn().hidden, true);

	// Attachments and Stop mode reveal the action button and move mic to secondary.
	const file = new dom.window.File(["hi"], "notes.txt", { type: "text/plain" });
	await attachments!.attachFiles([file]);
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), false);
	assert.equal(sendBtn().hidden, false);
	attachments!.removeAttachment(attachments!.getDraft()[0].id);
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), true);
	assert.equal(sendBtn().hidden, true);

	composer.setCapabilities({ canStop: true });
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), false);
	assert.equal(sendBtn().hidden, false);
	assert.equal(sendBtn().classList.contains("mur-generating"), true);
	composer.setCapabilities({ canStop: false });
	assert.equal(mic.classList.contains("mur-voice-btn-primary"), true);

	// Read-only disables mic and ignores clicks.
	composer.setCapabilities({ canSubmit: false, canEdit: false });
	assert.equal(mic.disabled, true);
	mic.click();
	await flush();
	assert.equal(MockMediaRecorder.instances.length, 0);
});

test("unlocks AudioContext synchronously, plays cues, records without timeslice, and transcribes without auto-sending", async (t) => {
	const mediaGate = Promise.withResolvers<MockMediaStream>();
	const transcribeGate = Promise.withResolvers<string>();

	const { advance, form, input, sendBtn, micBtn, doneBtn, busyBtn, controls, transcriptions, submissions } = setup(t, {
		getUserMedia: () => mediaGate.promise,
		voice: {
			soundCues: true,
			onTranscribe: (req) => {
				transcriptions.push(req);
				return transcribeGate.promise;
			},
		},
	});

	const inputEvents: string[] = [];
	input().addEventListener("input", () => inputEvents.push(input().value));

	// Starting enters recording UI immediately and unlocks AudioContext inside the tap before getUserMedia resolves.
	micBtn()!.click();
	assert.equal(MockAudioContext.instances.length, 1);
	assert.equal(MockAudioContext.instances[0].resumeCalls, 1);
	assert.equal(form().classList.contains("mur-voice-recording"), true);
	assert.equal(form().classList.contains("mur-voice-starting"), true);
	assert.equal(form().classList.contains("mur-voice-recording-empty"), true);
	assert.equal(input().readOnly, true);
	assert.equal(doneBtn().disabled, true);
	assert.equal(controls().hidden, false);
	assert.equal(sendBtn().hidden, true);

	// After getUserMedia and start chime, MediaRecorder starts with no timeslice.
	const stream = new MockMediaStream();
	mediaGate.resolve(stream);
	await new Promise((resolve) => setTimeout(resolve, 130));
	assert.equal(form().classList.contains("mur-voice-starting"), false);
	assert.equal(doneBtn().disabled, false);
	assert.deepEqual(MockMediaRecorder.instances[0].startCalls, [[]]);
	assert.ok(MockAudioContext.instances[0].oscillatorStarts >= 2);

	// Finishing plays stop chime synchronously before delayed track teardown and locks input while transcribing.
	advance(600);
	const startsBeforeStop = MockAudioContext.instances[0].oscillatorStarts;
	doneBtn().click();
	assert.ok(MockAudioContext.instances[0].oscillatorStarts > startsBeforeStop);
	assert.equal(stream.tracks[0].stopped, false);

	await flush();
	assert.equal(form().classList.contains("mur-voice-transcribing"), true);
	assert.equal(busyBtn().hidden, false);
	assert.equal(input().readOnly, true);
	assert.equal(input().placeholder, "Transcribing…");
	assert.equal(sendBtn().hidden, true);
	assert.equal(transcriptions[0].conversationId, "chat-1");
	assert.equal(transcriptions[0].durationMs, 600);

	await new Promise((resolve) => setTimeout(resolve, 130));
	assert.equal(stream.tracks[0].stopped, true);

	// Transcription inserts trimmed text, emits input, restores controls, and does not auto-send.
	transcribeGate.resolve("  Dictated question  ");
	await flush();
	assert.equal(input().value, "Dictated question");
	assert.deepEqual(inputEvents, ["Dictated question"]);
	assert.equal(input().readOnly, false);
	assert.equal(input().placeholder, "Message…");
	assert.equal(form().classList.contains("mur-voice-transcribing"), false);
	assert.equal(sendBtn().hidden, false);
	assert.equal(sendBtn().disabled, false);
	assert.equal(micBtn()!.classList.contains("mur-voice-btn-primary"), false);
	assert.equal(submissions.length, 0);
	assert.equal(dom.window.document.activeElement, input());
});

test("inserts inline dictation at saved cursor, protects draft changed mid-flight, and skips touch focus", async (t) => {
	const transcribeGate = Promise.withResolvers<string>();
	let call = 0;

	const { composer, form, input, startRecording, finishRecording } = setup(t, {
		finePointer: false,
		voice: {
			onTranscribe: () => {
				call++;
				return call === 1 ? Promise.resolve("dictated words") : transcribeGate.promise;
			},
		},
	});

	// Appending onto existing text keeps the textarea visible during recording and skips focus on coarse pointers.
	composer.setDraft("Context:");
	input().setSelectionRange(8, 8);
	input().blur();

	await startRecording();
	assert.equal(form().classList.contains("mur-voice-recording"), true);
	assert.equal(form().classList.contains("mur-voice-recording-empty"), false);

	await finishRecording();
	assert.equal(input().value, "Context: dictated words");
	assert.notEqual(dom.window.document.activeElement, input());

	// Replacing the draft via setDraft during transcription appends safely instead of overwriting stale selection offsets.
	composer.setDraft("old selected text");
	input().setSelectionRange(0, 17);
	await startRecording();
	await finishRecording();

	composer.setDraft("brand new draft");
	transcribeGate.resolve("extra words");
	await flush();
	assert.equal(input().value, "brand new draft extra words");
	assert.equal(composer.getDraft(), "brand new draft extra words");
});

test("cancels via button and Escape across all states without changing draft retry id", async (t) => {
	let dialogOpen = false;
	const pendingMedia = Promise.withResolvers<MockMediaStream>();
	let mediaCalls = 0;
	let abortSignal: AbortSignal | undefined;
	const transcribeGate = Promise.withResolvers<string>();

	const { composer, form, input, micBtn, cancelBtn, transcriptions, submissions, startRecording, finishRecording } =
		setup(t, {
			getUserMedia: () => {
				mediaCalls++;
				return mediaCalls === 1 ? pendingMedia.promise : Promise.resolve(new MockMediaStream());
			},
			onSubmit: () => false,
			voice: {
				canHandleEscape: () => !dialogOpen,
				onTranscribe: (req) => {
					abortSignal = req.signal;
					transcriptions.push(req);
					return transcribeGate.promise;
				},
			},
		});

	// Establish a failed submission so we can verify cancelled dictation preserves clientRequestId on retry.
	composer.setDraft("Keep my retry id");
	await composer.submit();
	assert.equal(submissions.length, 1);

	// Cancel during starting stops the late MediaStream tracks cleanly.
	micBtn()!.click();
	cancelBtn().click();
	const lateStream = new MockMediaStream();
	pendingMedia.resolve(lateStream);
	await flush();
	assert.equal(lateStream.tracks[0].stopped, true);
	assert.equal(form().classList.contains("mur-voice-recording"), false);

	// Escape respects canHandleEscape and event.defaultPrevented before cancelling active recording.
	await startRecording();
	dialogOpen = true;
	const blockedEsc = new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
	document.dispatchEvent(blockedEsc);
	assert.equal(blockedEsc.defaultPrevented, false);
	assert.equal(form().classList.contains("mur-voice-recording"), true);

	dialogOpen = false;
	const handledEsc = new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
	handledEsc.preventDefault();
	document.dispatchEvent(handledEsc);
	assert.equal(form().classList.contains("mur-voice-recording"), true);

	const esc = new dom.window.KeyboardEvent("keydown", { key: "Escape", cancelable: true });
	document.dispatchEvent(esc);
	assert.equal(esc.defaultPrevented, true);
	assert.equal(form().classList.contains("mur-voice-recording"), false);
	assert.equal(transcriptions.length, 0);

	// Cancelling during transcribing aborts signal, restores input, and ignores late results.
	await startRecording();
	await finishRecording();
	assert.equal(form().classList.contains("mur-voice-transcribing"), true);
	assert.equal(abortSignal?.aborted, false);

	cancelBtn().click();
	assert.equal(abortSignal?.aborted, true);
	assert.equal(form().classList.contains("mur-voice-transcribing"), false);
	assert.equal(input().placeholder, "Message…");
	assert.equal(input().readOnly, false);

	transcribeGate.resolve("Late text");
	await flush();
	assert.equal(input().value, "Keep my retry id");

	// Retrying the unchanged draft reuses the original clientRequestId.
	await composer.submit();
	assert.equal(submissions.length, 2);
	assert.equal(submissions[0].clientRequestId, submissions[1].clientRequestId);
});

test("updates timer, auto-stops at maxDurationSec, and recovers from unexpected stream or track end", async (t) => {
	const timers = mockRecordingTimers(t);
	const { advance, form, input, timer, notices, streams, startRecording } = setup(t, {
		voice: {
			maxDurationSec: 10,
			onTranscribe: async () => "Timed out speech",
		},
	});

	// Elapsed timer updates, marks near-limit, and auto-stops at maxDurationSec.
	await startRecording();
	const tick = timers.find((entry) => entry.isInterval);
	const limit = timers.find((entry) => !entry.isInterval && entry.delay === 10_000);
	assert.ok(tick);
	assert.ok(limit);

	advance(3000);
	tick.callback();
	assert.equal(timer().textContent, "0:03");
	assert.equal(timer().classList.contains("mur-voice-near-limit"), true);

	advance(7000);
	limit.callback();
	await flush();
	assert.equal(timers.active().length, 0);
	assert.deepEqual(notices.at(-1), { message: "Recording limit reached — transcribing…", isError: undefined });
	assert.equal(input().value, "Timed out speech");

	// Unexpected MediaRecorder.onstop clears timers, unlocks input, stops tracks, and reports interruption.
	await startRecording();
	assert.equal(timers.active().length, 2);
	MockMediaRecorder.instances.at(-1)!.emitStop();
	assert.equal(timers.active().length, 0);
	assert.equal(form().classList.contains("mur-voice-recording"), false);
	assert.equal(input().readOnly, false);
	assert.equal(streams.at(-1)!.tracks[0].stopped, true);
	assert.deepEqual(notices.at(-1), { message: "Recording was interrupted. Please try again.", isError: true });

	// External MediaStreamTrack end (e.g. mic disconnect) cleans up the same way.
	await startRecording();
	assert.equal(timers.active().length, 2);
	streams.at(-1)!.tracks[0].triggerEnded();
	assert.equal(timers.active().length, 0);
	assert.equal(form().classList.contains("mur-voice-recording"), false);
	assert.equal(input().readOnly, false);
	assert.deepEqual(notices.at(-1), { message: "Recording was interrupted. Please try again.", isError: true });
});

test("ignores tiny clips and reports empty transcriptions, microphone, recorder, and transcription failures", async (t) => {
	let mediaError: unknown = null;
	let transcribeResult: () => Promise<string> = async () => "   ";

	const { notices, errors, transcriptions, input, startRecording, finishRecording } = setup(t, {
		getUserMedia: async () => {
			if (mediaError) throw mediaError;
			return new MockMediaStream();
		},
		voice: {
			onTranscribe: async (req) => {
				transcriptions.push(req);
				return transcribeResult();
			},
		},
	});

	// Short (< 350ms) and tiny (< 200B) clips silently return to idle.
	await startRecording();
	await finishRecording(100);
	assert.equal(transcriptions.length, 0);
	assert.equal(notices.length, 0);

	MockMediaRecorder.chunkSize = 50;
	await startRecording();
	await finishRecording(500);
	assert.equal(transcriptions.length, 0);
	MockMediaRecorder.chunkSize = 512;

	// Empty transcription emits notice without changing draft.
	await startRecording();
	await finishRecording();
	assert.deepEqual(notices.at(-1), { message: "No speech detected.", isError: undefined });
	assert.equal(input().value, "");

	// Microphone error mappings.
	for (const [name, expected] of [
		["NotAllowedError", "Microphone access denied. Allow it in your browser settings."],
		["NotFoundError", "No microphone found."],
		["NotReadableError", "Microphone is in use by another application."],
		["UnknownError", "Could not access the microphone."],
	]) {
		mediaError = Object.assign(new Error("fail"), { name });
		await startRecording();
		assert.deepEqual(notices.at(-1), { message: expected, isError: true });
	}
	mediaError = null;

	// MediaRecorder construction, start, and runtime errors.
	MockMediaRecorder.throwOnConstruct = true;
	await startRecording();
	assert.deepEqual(notices.at(-1), { message: "Audio recording is not supported in this browser.", isError: true });
	MockMediaRecorder.throwOnConstruct = false;

	MockMediaRecorder.throwOnStart = true;
	await startRecording();
	assert.deepEqual(notices.at(-1), { message: "Could not start recording.", isError: true });
	MockMediaRecorder.throwOnStart = false;

	await startRecording();
	MockMediaRecorder.instances.at(-1)!.triggerError();
	assert.deepEqual(notices.at(-1), { message: "Recording was interrupted. Please try again.", isError: true });

	// Transcription rejection routes to onError, or falls back to onNotice when onError is omitted.
	const boom = new Error("Backend offline");
	transcribeResult = async () => {
		throw boom;
	};
	await startRecording();
	await finishRecording();
	assert.deepEqual(errors, [boom]);

	const fallback = setup(t, {
		voice: {
			onError: undefined,
			onTranscribe: async () => {
				throw new Error("Quota exceeded");
			},
		},
	});
	await fallback.startRecording();
	await fallback.finishRecording();
	assert.deepEqual(fallback.notices.at(-1), { message: "Quota exceeded", isError: true });
});

test("isolates audio across conversation switches, applies custom labels, and cleans up on read-only or destroy", async (t) => {
	const transcribeGate = Promise.withResolvers<string>();
	let transcriptionCount = 0;

	const {
		host,
		composer,
		form,
		input,
		sendBtn,
		micBtn,
		doneBtn,
		cancelBtn,
		busyBtn,
		streams,
		transcriptions,
		advance,
		startRecording,
	} = setup(t, {
		adoptedFormHtml:
			'<form class="mur-chat-form"><textarea class="mur-chat-input" placeholder="Write"></textarea><div class="mur-form-footer-right"><button type="submit" class="mur-send-btn"></button></div></form>',
		voice: {
			onTranscribe: (req) => {
				transcriptions.push(req);
				transcriptionCount++;
				return transcriptionCount === 1 ? Promise.resolve("Chat 2 text") : transcribeGate.promise;
			},
			labels: {
				voiceInput: "Голосовой ввод",
				cancelRecording: "Отменить запись",
				cancelTranscription: "Отменить распознавание",
				finishRecording: "Завершить диктовку",
				transcribing: "Распознаём речь…",
			},
		},
	});

	// Controls mount before .mur-form-footer-right, hide wrapper with Send, and apply custom labels.
	const wrapper = host.querySelector<HTMLElement>(".mur-form-footer-right")!;
	assert.equal(micBtn()!.parentElement, form());
	assert.equal(micBtn()!.nextElementSibling?.nextElementSibling, wrapper);
	assert.equal(sendBtn().hidden, true);
	assert.equal(wrapper.hidden, true);
	assert.equal(micBtn()!.getAttribute("aria-label"), "Голосовой ввод");
	assert.equal(doneBtn().getAttribute("aria-label"), "Завершить диктовку");
	assert.equal(cancelBtn().getAttribute("aria-label"), "Отменить запись");
	assert.equal(busyBtn().getAttribute("aria-label"), "Распознаём речь…");

	// Rapid chat switch cancels chat-1 and keeps any late dataavailable from bleeding into chat-2's clip.
	MockMediaRecorder.manualStop = true;
	MockMediaRecorder.nextPayloadByte = 0x11;
	await startRecording();
	const rec1DataHandler = MockMediaRecorder.instances[0].ondataavailable!;
	assert.ok(rec1DataHandler);

	composer.setConversation("chat-2");
	assert.equal(form().classList.contains("mur-voice-recording"), false);
	assert.equal(streams[0].tracks[0].stopped, true);

	MockMediaRecorder.nextPayloadByte = 0x22;
	await startRecording();
	const rec2 = MockMediaRecorder.instances[1];
	rec1DataHandler({ data: new Blob([new Uint8Array(300).fill(0x11)], { type: "audio/webm" }) });
	advance(500);
	doneBtn().click();
	rec2.emitData(0x22, 400);
	rec2.emitStop();
	await flush();

	assert.equal(transcriptions.length, 1);
	assert.equal(transcriptions[0].conversationId, "chat-2");
	const bytes = new Uint8Array(await transcriptions[0].audio.arrayBuffer());
	assert.equal(bytes.length, 400);
	assert.equal(
		bytes.every((b) => b === 0x22),
		true,
	);
	assert.equal(input().value, "Chat 2 text");

	// Switching to read-only cancels recording; destroying while finishing/transcribing restores DOM and stops tracks.
	MockMediaRecorder.manualStop = false;
	await startRecording();
	composer.setCapabilities({ canSubmit: false, canEdit: false });
	assert.equal(form().classList.contains("mur-voice-recording"), false);
	composer.setCapabilities({ canSubmit: true, canEdit: true });

	// Cancelling mid-stop (before onstop fires) releases tracks immediately.
	MockMediaRecorder.manualStop = true;
	await startRecording();
	advance(500);
	doneBtn().click();
	const midStopStream = streams.at(-1)!;
	cancelBtn().click();
	assert.equal(midStopStream.tracks[0].stopped, true);
	MockMediaRecorder.manualStop = false;

	composer.setDraft("");
	await startRecording();
	advance(500);
	doneBtn().click();
	await flush();
	assert.equal(input().placeholder, "Распознаём речь…");
	assert.equal(cancelBtn().getAttribute("aria-label"), "Отменить распознавание");

	composer.destroy();
	assert.equal(input().placeholder, "Write");
	assert.equal(input().readOnly, false);
	assert.equal(form().classList.contains("mur-voice-transcribing"), false);
	assert.equal(host.querySelector(".mur-voice-btn"), null);
	assert.equal(host.querySelector(".mur-voice-controls"), null);
	assert.equal(sendBtn().hidden, false);
	assert.equal(wrapper.hidden, false);

	transcribeGate.resolve("ignored");
	await flush();
	assert.equal(input().value, "");
});
