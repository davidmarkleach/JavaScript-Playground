/*
 * GH4 Studio — color math.
 *
 * Builds a 3D LUT that turns GH4 footage (V-Log L or a Rec.709 profile such as
 * Cine-D / Standard) into an Alexa-style Rec.709 image: a LogC-style highlight
 * roll-off, soft contrast, gently held-back saturation and warm skin tones.
 * It is an approximation of that look, not ARRI's own LUT.
 *
 * The same LUT drives the live WebGL preview and the downloadable .cube file,
 * so what you see in the browser is what you get in Premiere / Resolve / FCP.
 */
(function (root) {
	'use strict';

	// --- Panasonic V-Log / V-Log L -> scene linear -------------------------
	function vlogToLinear(x) {
		return x < 0.181
			? (x - 0.125) / 5.6
			: Math.pow(10, (x - 0.598206) / 0.241514) - 0.00873;
	}

	// V-Gamut -> Rec.709 primaries (linear light)
	const VGAMUT_TO_709 = [
		[1.806576, -0.695697, -0.110879],
		[-0.17009, 1.305955, -0.135865],
		[-0.025206, -0.154468, 1.179674],
	];

	// Rec.709 display code value -> approximate scene linear, scaled so
	// that a typical 709 mid grey (~42%) lands near 18% linear.
	function rec709ToLinear(x) {
		return Math.pow(Math.max(x, 0), 2.4) * 1.44;
	}

	// --- Scene linear -> LogC3-style encoding (EI 800 constants) ------------
	function linearToLogC(x) {
		return x > 0.010591
			? 0.24719 * Math.log10(5.555556 * x + 0.052272) + 0.385537
			: 5.367655 * x + 0.092809;
	}

	const GREY_LOGC = linearToLogC(0.18);
	const BLACK_LOGC = linearToLogC(0);
	const WHITE_LOGC = linearToLogC(40); // where the curve finally reaches 100%

	function sigmoid(x) {
		return 1 / (1 + Math.exp(-x));
	}

	// Tone curve in log space: a normalized S-curve with long highlight
	// shoulder. `pivot` is solved so 18% grey lands on `greyOut`.
	function makeToneCurve(contrast, greyOut) {
		const k = contrast;
		const curve = (m) => {
			const lo = sigmoid(k * (BLACK_LOGC - m));
			const hi = sigmoid(k * (WHITE_LOGC - m));
			return (x) => (sigmoid(k * (x - m)) - lo) / (hi - lo);
		};
		// Bisection: output at grey decreases as m increases.
		let a = 0,
			b = 1.2;
		for (let i = 0; i < 40; i++) {
			const m = (a + b) / 2;
			if (curve(m)(GREY_LOGC) > greyOut) a = m;
			else b = m;
		}
		return curve((a + b) / 2);
	}

	function smoothstep(e0, e1, x) {
		const t = Math.min(Math.max((x - e0) / (e1 - e0), 0), 1);
		return t * t * (3 - 2 * t);
	}

	const DEFAULTS = {
		input: 'vlog', // 'vlog' | 'rec709'
		exposure: 0, // stops
		warmth: 0.15, // -1 .. 1
		tint: 0, // -1 (green) .. 1 (magenta)
		contrast: 5.2, // S-curve steepness in log space
		saturation: 0.92, // linear-light saturation
		filmic: 0.5, // 0..1 amount of the split-tone / skin "look"
	};

	/**
	 * Returns a function (r, g, b in 0..1 camera code values) -> [r, g, b]
	 * display-referred Rec.709 code values in 0..1.
	 */
	function makeTransform(opts) {
		const o = Object.assign({}, DEFAULTS, opts);
		const tone = makeToneCurve(o.contrast, 0.41);
		const gain = Math.pow(2, o.exposure);
		const wbR = gain * (1 + 0.1 * o.warmth) * (1 + 0.03 * o.tint);
		const wbG = gain * (1 - 0.06 * o.tint);
		const wbB = gain * (1 - 0.1 * o.warmth) * (1 + 0.03 * o.tint);
		const sat = o.saturation;
		const look = o.filmic;
		const isLog = o.input === 'vlog';
		const M = VGAMUT_TO_709;

		return function (r, g, b) {
			let R, G, B;
			if (isLog) {
				const lr = vlogToLinear(r),
					lg = vlogToLinear(g),
					lb = vlogToLinear(b);
				R = M[0][0] * lr + M[0][1] * lg + M[0][2] * lb;
				G = M[1][0] * lr + M[1][1] * lg + M[1][2] * lb;
				B = M[2][0] * lr + M[2][1] * lg + M[2][2] * lb;
			} else {
				R = rec709ToLinear(r);
				G = rec709ToLinear(g);
				B = rec709ToLinear(b);
			}

			// White balance + exposure
			R *= wbR;
			G *= wbG;
			B *= wbB;

			// Saturation in linear light (Alexa colour reads a touch restrained)
			let Y = 0.2126 * R + 0.7152 * G + 0.0722 * B;
			R = Y + (R - Y) * sat;
			G = Y + (G - Y) * sat;
			B = Y + (B - Y) * sat;

			// Skin-friendly nudge: pull greens a little toward cyan and keep
			// warm hues warm, scaled by the "look" amount.
			const gExcess = Math.max(0, G - Math.max(R, B));
			B += gExcess * 0.12 * look;
			R -= gExcess * 0.05 * look;

			// Tone map per channel in log space -> natural highlight desaturation
			R = tone(linearToLogC(R));
			G = tone(linearToLogC(G));
			B = tone(linearToLogC(B));

			// Split tone: cool shadows, warm highlights (subtle)
			const L = 0.2126 * R + 0.7152 * G + 0.0722 * B;
			const sh = (1 - smoothstep(0.0, 0.45, L)) * look;
			const hi = smoothstep(0.55, 1.0, L) * look;
			R += -0.018 * sh + 0.02 * hi;
			G += 0.004 * sh + 0.006 * hi;
			B += 0.022 * sh - 0.025 * hi;

			// Roll highlight saturation toward white like a film/sensor shoulder
			const hd = smoothstep(0.8, 1.0, L) * 0.6;
			R += (L - R) * hd;
			G += (L - G) * hd;
			B += (L - B) * hd;

			return [
				Math.min(Math.max(R, 0), 1),
				Math.min(Math.max(G, 0), 1),
				Math.min(Math.max(B, 0), 1),
			];
		};
	}

	/** Float32Array of size^3 * 4 (RGBA), red fastest — matches .cube order. */
	function buildLUT(opts, size) {
		size = size || 33;
		const fn = makeTransform(opts);
		const data = new Float32Array(size * size * size * 4);
		let i = 0;
		for (let b = 0; b < size; b++) {
			for (let g = 0; g < size; g++) {
				for (let r = 0; r < size; r++) {
					const out = fn(r / (size - 1), g / (size - 1), b / (size - 1));
					data[i++] = out[0];
					data[i++] = out[1];
					data[i++] = out[2];
					data[i++] = 1;
				}
			}
		}
		return { size, data };
	}

	function lutToCube(lut, title) {
		const lines = [
			'# Created with GH4 Studio (Alexa-style look, approximation)',
			`TITLE "${title}"`,
			`LUT_3D_SIZE ${lut.size}`,
			'DOMAIN_MIN 0.0 0.0 0.0',
			'DOMAIN_MAX 1.0 1.0 1.0',
		];
		const d = lut.data;
		for (let i = 0; i < d.length; i += 4) {
			lines.push(`${d[i].toFixed(6)} ${d[i + 1].toFixed(6)} ${d[i + 2].toFixed(6)}`);
		}
		return lines.join('\n') + '\n';
	}

	const api = { DEFAULTS, makeTransform, buildLUT, lutToCube, vlogToLinear, linearToLogC };
	if (typeof module !== 'undefined' && module.exports) module.exports = api;
	else root.GH4Look = api;
})(typeof window !== 'undefined' ? window : globalThis);
