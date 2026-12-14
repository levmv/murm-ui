type AudioWindow = Window & {
	AudioContext?: typeof AudioContext;
	webkitAudioContext?: typeof AudioContext;
};

export function createAudioContext(win: Window | undefined): AudioContext | null {
	const audioWin = win as AudioWindow | undefined;
	const Ctor =
		audioWin?.AudioContext ??
		audioWin?.webkitAudioContext ??
		(typeof AudioContext !== "undefined" ? AudioContext : undefined);
	if (!Ctor) return null;
	try {
		return new Ctor();
	} catch {
		return null;
	}
}

/**
 * Soft synthesized start/stop cues via Web Audio API (no external sound files).
 * Returns total cue duration in ms so recording starts after the start chime
 * ends and media cleanup waits until the stop chime finishes on iOS/iPadOS.
 */
export function playCue(ctx: AudioContext | null, kind: "start" | "stop", enabled: boolean): number {
	if (!enabled || !ctx || ctx.state === "closed") return 0;
	try {
		if (ctx.state === "suspended") void ctx.resume().catch(() => {});
		const now = ctx.currentTime;
		const notes: [number, number, number, number][] =
			kind === "start"
				? [
						[523, 0, 0.032, 0.24],
						[784, 0.028, 0.052, 0.26],
					]
				: [
						[659, 0, 0.035, 0.22],
						[440, 0.032, 0.06, 0.24],
					];
		let end = 0;
		for (const [freq, offset, dur, peak] of notes) {
			const osc = ctx.createOscillator();
			const gain = ctx.createGain();
			const t0 = now + offset;
			const t1 = t0 + dur;
			osc.type = "sine";
			osc.frequency.setValueAtTime(freq, t0);
			gain.gain.setValueAtTime(0.0001, t0);
			gain.gain.linearRampToValueAtTime(peak, t0 + 0.008);
			gain.gain.exponentialRampToValueAtTime(0.0001, t1);
			osc.connect(gain);
			gain.connect(ctx.destination);
			osc.start(t0);
			osc.stop(t1 + 0.006);
			if (offset + dur > end) end = offset + dur;
		}
		return Math.ceil(end * 1000) + 12;
	} catch {
		return 0;
	}
}
