export class WaveformMeter {
	private levels: number[] = [];
	private analyser: AnalyserNode | null = null;
	private rafId = 0;
	private active = false;

	constructor(
		private readonly canvas: HTMLCanvasElement,
		private readonly win: Window | undefined,
	) {}

	reset(): void {
		this.levels = [];
		this.draw();
	}

	start(media: MediaStream, audioCtx: AudioContext | null): void {
		this.stop();
		this.active = true;
		this.levels = [];
		this.draw();

		let samples: Uint8Array<ArrayBuffer> | null = null;
		if (audioCtx) {
			try {
				if (audioCtx.state === "suspended") void audioCtx.resume().catch(() => {});
				const source = audioCtx.createMediaStreamSource(media);
				const node = audioCtx.createAnalyser();
				node.fftSize = 256;
				node.smoothingTimeConstant = 0.55;
				source.connect(node);
				this.analyser = node;
				samples = new Uint8Array(new ArrayBuffer(node.frequencyBinCount));
			} catch {
				// Fall back to baseline timeline if Web Audio analyser fails.
			}
		}

		const reducedMotion = this.win?.matchMedia?.("(prefers-reduced-motion: reduce)").matches ?? false;
		const sampleInterval = reducedMotion ? 140 : 55;
		let lastSample = typeof performance !== "undefined" ? performance.now() : Date.now();
		let peakRms = 0;

		const frame = (now: number) => {
			if (!this.active) return;
			if (this.analyser && samples) {
				this.analyser.getByteTimeDomainData(samples);
				let sum = 0;
				for (let i = 0; i < samples.length; i++) {
					const norm = (samples[i] - 128) / 128;
					sum += norm * norm;
				}
				const rms = Math.sqrt(sum / samples.length);
				if (rms > peakRms) peakRms = rms;
			}
			if (now - lastSample >= sampleInterval) {
				lastSample = now;
				// Emphasize speech dynamics while keeping background noise as subtle ticks.
				const normalized = peakRms < 0.012 ? 0.06 : Math.min(1, Math.min(1, peakRms * 5.2) ** 0.72);
				this.levels.push(normalized);
				peakRms = 0;
				this.draw();
			}
			this.rafId = this.scheduleFrame(frame);
		};
		this.rafId = this.scheduleFrame(frame);
	}

	stop(): void {
		this.active = false;
		if (this.rafId) {
			this.cancelFrame(this.rafId);
			this.rafId = 0;
		}
		if (this.analyser) {
			this.analyser.disconnect();
			this.analyser = null;
		}
		this.levels = [];
	}

	draw(): void {
		const rect = this.canvas.getBoundingClientRect();
		const width = Math.floor(rect.width);
		const height = Math.floor(rect.height);
		if (width <= 0 || height <= 0) return;

		const dpr = Math.min(this.win?.devicePixelRatio || 1, 2);
		const pxW = Math.round(width * dpr);
		const pxH = Math.round(height * dpr);
		if (this.canvas.width !== pxW || this.canvas.height !== pxH) {
			this.canvas.width = pxW;
			this.canvas.height = pxH;
		}
		const ctx2d = this.canvas.getContext("2d");
		if (!ctx2d) return;
		ctx2d.setTransform(dpr, 0, 0, dpr, 0, 0);
		ctx2d.clearRect(0, 0, width, height);

		const styles = this.win?.getComputedStyle(this.canvas);
		const activeColor = styles?.color || "#ef4444";
		const baseColor =
			styles?.getPropertyValue("--mur-voice-wave-base").trim() ||
			styles?.getPropertyValue("--mur-border").trim() ||
			"#e5e7eb";
		const barWidth = 2.5;
		const step = 5.5;
		const count = Math.max(1, Math.floor((width - barWidth) / step) + 1);
		if (this.levels.length > count) {
			this.levels.splice(0, this.levels.length - count);
		}
		const cy = height / 2;
		const maxBarH = Math.max(8, height - 4);
		const rightEdge = width - barWidth / 2;
		ctx2d.lineWidth = barWidth;
		ctx2d.lineCap = "round";

		// Unfilled baseline dots on the left, live scrolling bars on the right.
		for (let i = 0; i < count; i++) {
			const x = rightEdge - i * step;
			const levelIdx = this.levels.length - 1 - i;
			if (levelIdx < 0) {
				ctx2d.strokeStyle = baseColor;
				ctx2d.beginPath();
				ctx2d.moveTo(x, cy - 0.5);
				ctx2d.lineTo(x, cy + 0.5);
				ctx2d.stroke();
			} else {
				const level = this.levels[levelIdx];
				const barH = Math.max(2, level * maxBarH);
				ctx2d.strokeStyle = level > 0.09 ? activeColor : baseColor;
				ctx2d.beginPath();
				ctx2d.moveTo(x, cy - barH / 2);
				ctx2d.lineTo(x, cy + barH / 2);
				ctx2d.stroke();
			}
		}
	}

	private scheduleFrame(callback: FrameRequestCallback): number {
		if (this.win?.requestAnimationFrame) return this.win.requestAnimationFrame(callback);
		if (typeof requestAnimationFrame === "function") return requestAnimationFrame(callback);
		return 0;
	}

	private cancelFrame(id: number): void {
		if (this.win?.cancelAnimationFrame) this.win.cancelAnimationFrame(id);
		else if (typeof cancelAnimationFrame === "function") cancelAnimationFrame(id);
	}
}
