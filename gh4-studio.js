/*
 * GH4 Studio
 *
 * 1. Vertical metadata: the GH4 never writes orientation for video, so clips
 *    shot on their side play sideways. We patch the display matrix in each
 *    video track's `tkhd` box (ISO-BMFF / QuickTime) — the same tag phones
 *    write — so players, Instagram, YouTube, Premiere etc. show it upright.
 *    Only 36 bytes change; the rest of the file is streamed through untouched
 *    via lazy Blob slices, so even multi-GB 4K clips use almost no memory.
 *
 * 2. Alexa-style look: a 3D LUT from gh4-look.js, previewed live in WebGL2
 *    and downloadable as a .cube file.
 */
(function () {
	'use strict';

	// ---------------------------------------------------------------------
	// ISO-BMFF / QuickTime parsing
	// ---------------------------------------------------------------------
	const CONTAINERS = new Set(['moov', 'trak', 'mdia', 'minf', 'stbl', 'edts']);
	const MAX_MOOV = 256 * 1024 * 1024;

	async function readBytes(blob, start, len) {
		return new Uint8Array(await blob.slice(start, start + len).arrayBuffer());
	}

	function fourcc(u8, o) {
		return String.fromCharCode(u8[o], u8[o + 1], u8[o + 2], u8[o + 3]);
	}

	// Find the top-level `moov` box without reading the whole file.
	async function findMoov(file) {
		let pos = 0;
		while (pos + 8 <= file.size) {
			const h = await readBytes(file, pos, 16);
			const dv = new DataView(h.buffer);
			let size = dv.getUint32(0);
			const type = fourcc(h, 4);
			if (size === 1) size = Number(dv.getBigUint64(8));
			else if (size === 0) size = file.size - pos;
			if (size < 8) throw new Error('Corrupt file: bad box size at ' + pos);
			if (type === 'moov') return { start: pos, size };
			pos += size;
		}
		throw new Error('No moov box found — is this an MP4 / MOV file?');
	}

	function walk(u8, start, end, base, out, trak, parent) {
		const dv = new DataView(u8.buffer, u8.byteOffset, u8.byteLength);
		let p = start;
		while (p + 8 <= end) {
			let size = dv.getUint32(p);
			const type = fourcc(u8, p + 4);
			let hdr = 8;
			if (size === 1) {
				size = Number(dv.getBigUint64(p + 8));
				hdr = 16;
			} else if (size === 0) size = end - p;
			if (size < hdr || p + size > end) break;

			if (type === 'trak') {
				const t = {};
				walk(u8, p + hdr, p + size, base, out, t, type);
				out.push(t);
			} else if (CONTAINERS.has(type)) {
				walk(u8, p + hdr, p + size, base, out, trak, type);
			} else if (type === 'tkhd' && trak) {
				const v = u8[p + hdr];
				const m = p + hdr + (v === 1 ? 52 : 40);
				trak.matrixOffset = base + m; // absolute file offset
				trak.matrix = [];
				for (let i = 0; i < 9; i++) trak.matrix.push(dv.getInt32(m + i * 4));
				trak.width = dv.getUint32(m + 36) / 65536;
				trak.height = dv.getUint32(m + 40) / 65536;
			} else if (type === 'hdlr' && trak && parent === 'mdia') {
				// MOV also has a data-handler hdlr under minf; only mdia's names the media type
				trak.handler = fourcc(u8, p + hdr + 8);
			}
			p += size;
		}
	}

	async function inspect(file) {
		const moov = await findMoov(file);
		if (moov.size > MAX_MOOV) throw new Error('moov box is unexpectedly large');
		const u8 = await readBytes(file, moov.start, moov.size);
		const traks = [];
		const hdr = new DataView(u8.buffer).getUint32(0) === 1 ? 16 : 8;
		walk(u8, hdr, u8.length, moov.start, traks, null, 'moov');
		const video = traks.filter((t) => t.handler === 'vide' && t.matrixOffset);
		if (!video.length) throw new Error('No video track found');
		return { video, rotation: matrixToRotation(video[0].matrix) };
	}

	function matrixToRotation(m) {
		const a = m[0] / 65536,
			b = m[1] / 65536;
		const deg = Math.round((Math.atan2(b, a) * 180) / Math.PI);
		return ((deg % 360) + 360) % 360;
	}

	// Display matrix {a b u, c d v, tx ty w}; a-d, tx, ty are 16.16, u v w 2.30.
	function rotationMatrix(rot, w, h) {
		const F = 65536;
		const W = 1 << 30;
		switch (rot) {
			case 90: return [0, F, 0, -F, 0, 0, Math.round(h * F), 0, W];
			case 180: return [-F, 0, 0, 0, -F, 0, Math.round(w * F), Math.round(h * F), W];
			case 270: return [0, -F, 0, F, 0, 0, 0, Math.round(w * F), W];
			default: return [F, 0, 0, 0, F, 0, 0, 0, W];
		}
	}

	function withRotation(file, info, rot) {
		const parts = [];
		let pos = 0;
		const tracks = info.video.slice().sort((x, y) => x.matrixOffset - y.matrixOffset);
		for (const t of tracks) {
			const bytes = new Uint8Array(36);
			const dv = new DataView(bytes.buffer);
			rotationMatrix(rot, t.width, t.height).forEach((n, i) => dv.setInt32(i * 4, n));
			parts.push(file.slice(pos, t.matrixOffset), bytes);
			pos = t.matrixOffset + 36;
		}
		parts.push(file.slice(pos));
		return new Blob(parts, { type: file.type || 'video/quicktime' });
	}

	// Exposed for testing in Node.
	if (typeof window === 'undefined') {
		module.exports = { inspect, withRotation, matrixToRotation };
		return;
	}

	// ---------------------------------------------------------------------
	// UI
	// ---------------------------------------------------------------------
	const $ = (s) => document.querySelector(s);
	const video = $('#video');
	const canvas = $('#view');
	const statusEl = $('#status');

	const state = {
		file: null,
		info: null,
		rotation: 0, // desired display rotation
		baked: 0, // rotation the browser already applies to decoded frames
		look: Object.assign({}, GH4Look.DEFAULTS),
		split: 0,
		exporting: false,
	};

	function setStatus(msg, err) {
		statusEl.textContent = msg || '';
		statusEl.classList.toggle('err', !!err);
	}

	function download(blob, name) {
		const url = URL.createObjectURL(blob);
		const a = document.createElement('a');
		a.href = url;
		a.download = name;
		document.body.appendChild(a);
		a.click();
		a.remove();
		setTimeout(() => URL.revokeObjectURL(url), 60000);
	}

	function baseName() {
		const n = state.file ? state.file.name : 'clip.mov';
		const i = n.lastIndexOf('.');
		return { stem: i > 0 ? n.slice(0, i) : n, ext: i > 0 ? n.slice(i) : '.mov' };
	}

	// ---------------- WebGL2 ----------------
	const gl = canvas.getContext('webgl2', { premultipliedAlpha: false });
	let prog, videoTex, lutTex, uRot, uSplit;

	function initGL() {
		const vs = `#version 300 es
			in vec2 p; out vec2 uv; uniform int rot;
			void main() {
				vec2 o = vec2(p.x * 0.5 + 0.5, 0.5 - p.y * 0.5); // output uv, top-left origin
				if (rot == 90) uv = vec2(o.y, 1.0 - o.x);
				else if (rot == 180) uv = vec2(1.0 - o.x, 1.0 - o.y);
				else if (rot == 270) uv = vec2(1.0 - o.y, o.x);
				else uv = o;
				gl_Position = vec4(p, 0.0, 1.0);
			}`;
		const fs = `#version 300 es
			precision highp float; precision highp sampler3D;
			in vec2 uv; out vec4 color;
			uniform sampler2D src; uniform sampler3D lut; uniform float lutSize; uniform float split;
			void main() {
				vec3 c = texture(src, uv).rgb;
				vec3 s = c * ((lutSize - 1.0) / lutSize) + 0.5 / lutSize;
				vec3 g = texture(lut, s).rgb;
				// position across the output canvas for the before/after wipe
				color = vec4(gl_FragCoord.x < split ? c : g, 1.0);
			}`;
		const sh = (type, src) => {
			const s = gl.createShader(type);
			gl.shaderSource(s, src);
			gl.compileShader(s);
			if (!gl.getShaderParameter(s, gl.COMPILE_STATUS)) throw new Error(gl.getShaderInfoLog(s));
			return s;
		};
		prog = gl.createProgram();
		gl.attachShader(prog, sh(gl.VERTEX_SHADER, vs));
		gl.attachShader(prog, sh(gl.FRAGMENT_SHADER, fs));
		gl.linkProgram(prog);
		if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) throw new Error(gl.getProgramInfoLog(prog));
		gl.useProgram(prog);

		const buf = gl.createBuffer();
		gl.bindBuffer(gl.ARRAY_BUFFER, buf);
		gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1, -1, 1, -1, -1, 1, 1, 1]), gl.STATIC_DRAW);
		const loc = gl.getAttribLocation(prog, 'p');
		gl.enableVertexAttribArray(loc);
		gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);

		videoTex = gl.createTexture();
		gl.activeTexture(gl.TEXTURE0);
		gl.bindTexture(gl.TEXTURE_2D, videoTex);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);

		lutTex = gl.createTexture();
		gl.activeTexture(gl.TEXTURE1);
		gl.bindTexture(gl.TEXTURE_3D, lutTex);
		for (const p of [gl.TEXTURE_WRAP_S, gl.TEXTURE_WRAP_T, gl.TEXTURE_WRAP_R])
			gl.texParameteri(gl.TEXTURE_3D, p, gl.CLAMP_TO_EDGE);
		gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MIN_FILTER, gl.LINEAR);
		gl.texParameteri(gl.TEXTURE_3D, gl.TEXTURE_MAG_FILTER, gl.LINEAR);

		gl.uniform1i(gl.getUniformLocation(prog, 'src'), 0);
		gl.uniform1i(gl.getUniformLocation(prog, 'lut'), 1);
		uRot = gl.getUniformLocation(prog, 'rot');
		uSplit = gl.getUniformLocation(prog, 'split');
	}

	function uploadLUT() {
		const lut = GH4Look.buildLUT(state.look, 33);
		gl.activeTexture(gl.TEXTURE1);
		gl.texImage3D(gl.TEXTURE_3D, 0, gl.RGBA16F, lut.size, lut.size, lut.size, 0, gl.RGBA, gl.FLOAT, lut.data);
		gl.uniform1f(gl.getUniformLocation(prog, 'lutSize'), lut.size);
		draw();
	}

	function previewRotation() {
		return (((state.rotation - state.baked) % 360) + 360) % 360;
	}

	function sizeCanvas(maxEdge) {
		const vw = video.videoWidth,
			vh = video.videoHeight;
		if (!vw) return;
		const r = previewRotation();
		let w = r % 180 ? vh : vw;
		let h = r % 180 ? vw : vh;
		const k = Math.min(1, maxEdge / Math.max(w, h));
		w = Math.round((w * k) / 2) * 2;
		h = Math.round((h * k) / 2) * 2;
		if (canvas.width !== w || canvas.height !== h) {
			canvas.width = w;
			canvas.height = h;
		}
	}

	function draw() {
		if (!video.videoWidth || video.readyState < 2) return;
		gl.viewport(0, 0, canvas.width, canvas.height);
		gl.activeTexture(gl.TEXTURE0);
		gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, video);
		gl.uniform1i(uRot, previewRotation());
		gl.uniform1f(uSplit, state.exporting ? 0 : state.split * canvas.width);
		gl.drawArrays(gl.TRIANGLE_STRIP, 0, 4);
	}

	function loop() {
		draw();
		updateTime();
		if (!video.paused) {
			if (video.requestVideoFrameCallback) video.requestVideoFrameCallback(loop);
			else requestAnimationFrame(loop);
		}
	}

	function fmt(t) {
		const m = Math.floor(t / 60);
		const s = Math.floor(t % 60);
		return m + ':' + String(s).padStart(2, '0');
	}

	function updateTime() {
		if (!video.duration) return;
		$('#time').textContent = fmt(video.currentTime) + ' / ' + fmt(video.duration);
		$('#scrub').value = video.currentTime / video.duration;
	}

	// ---------------- controls ----------------
	function syncControls() {
		document.querySelectorAll('#rotation button').forEach((b) =>
			b.classList.toggle('on', +b.dataset.rot === state.rotation)
		);
		document.querySelectorAll('#input button').forEach((b) =>
			b.classList.toggle('on', b.dataset.input === state.look.input)
		);
		document.querySelectorAll('.gs-sliders input').forEach((el) => {
			const k = el.dataset.k;
			el.value = state.look[k];
			const v = state.look[k];
			document.querySelector(`output[data-for="${k}"]`).textContent =
				k === 'exposure' ? (v >= 0 ? '+' : '') + (+v).toFixed(2) + ' EV' : (+v).toFixed(2);
		});
	}

	document.querySelectorAll('#rotation button').forEach((b) =>
		b.addEventListener('click', () => {
			state.rotation = +b.dataset.rot;
			syncControls();
			sizeCanvas(1280);
			draw();
		})
	);

	document.querySelectorAll('#input button').forEach((b) =>
		b.addEventListener('click', () => {
			state.look.input = b.dataset.input;
			syncControls();
			uploadLUT();
		})
	);

	let lutPending = false;
	document.querySelectorAll('.gs-sliders input').forEach((el) =>
		el.addEventListener('input', () => {
			state.look[el.dataset.k] = parseFloat(el.value);
			syncControls();
			if (!lutPending) {
				lutPending = true;
				requestAnimationFrame(() => {
					lutPending = false;
					uploadLUT();
				});
			}
		})
	);

	$('#reset').addEventListener('click', () => {
		state.look = Object.assign({}, GH4Look.DEFAULTS, { input: state.look.input });
		syncControls();
		uploadLUT();
	});

	$('#wipe').addEventListener('input', (e) => {
		state.split = parseFloat(e.target.value);
		draw();
	});

	$('#play').addEventListener('click', () => {
		if (video.paused) video.play();
		else video.pause();
	});
	video.addEventListener('play', () => {
		$('#play').textContent = 'Pause';
		loop();
	});
	video.addEventListener('pause', () => ($('#play').textContent = 'Play'));
	video.addEventListener('seeked', () => {
		draw();
		updateTime();
	});
	$('#scrub').addEventListener('input', (e) => {
		if (video.duration) video.currentTime = e.target.value * video.duration;
	});

	// ---------------- file loading ----------------
	async function load(file) {
		state.file = file;
		state.info = null;
		setStatus('Reading ' + file.name + '…');
		try {
			state.info = await inspect(file);
			const t = state.info.video[0];
			state.rotation = state.info.rotation;
			$('#file-info').textContent =
				`${t.width}×${t.height} · ${(file.size / 1048576).toFixed(1)} MB · current tag: ${
					state.info.rotation ? state.info.rotation + '°' : 'none'
				}`;
		} catch (e) {
			$('#file-info').textContent = 'Could not read container: ' + e.message;
		}
		$('#save-rot').disabled = !state.info;

		video.src = URL.createObjectURL(file);
		video.load();
	}

	video.addEventListener('loadedmetadata', () => {
		// If the browser already rotated frames for an existing tag, its
		// reported size is swapped relative to the track's stored size.
		const t = state.info && state.info.video[0];
		state.baked = 0;
		if (t && state.info.rotation % 180 && t.width > t.height !== video.videoWidth > video.videoHeight)
			state.baked = state.info.rotation;
		$('#workspace').classList.remove('hidden');
		$('#drop').classList.add('compact');
		syncControls();
		sizeCanvas(1280);
		setStatus('');
	});
	video.addEventListener('loadeddata', () => {
		uploadLUT();
		// A paused, never-seeked video often has no uploadable frame yet;
		// a tiny seek makes the browser decode one (the seeked handler draws).
		video.currentTime = Math.min(0.04, video.duration / 2 || 0);
	});
	video.addEventListener('error', () =>
		setStatus(
			"This browser can't decode the clip for preview (common for 4K 10-bit / HEVC). " +
				'Saving the vertical copy and the LUT still works.',
			true
		)
	);

	$('#file').addEventListener('change', (e) => e.target.files[0] && load(e.target.files[0]));
	const drop = $('#drop');
	['dragenter', 'dragover'].forEach((ev) =>
		drop.addEventListener(ev, (e) => {
			e.preventDefault();
			drop.classList.add('over');
		})
	);
	['dragleave', 'drop'].forEach((ev) => drop.addEventListener(ev, () => drop.classList.remove('over')));
	drop.addEventListener('drop', (e) => {
		e.preventDefault();
		if (e.dataTransfer.files[0]) load(e.dataTransfer.files[0]);
	});

	// ---------------- outputs ----------------
	$('#save-rot').addEventListener('click', () => {
		if (!state.info) return;
		const { stem, ext } = baseName();
		const tag = state.rotation ? '_vertical' + state.rotation : '_landscape';
		download(withRotation(state.file, state.info, state.rotation), stem + tag + ext);
		setStatus('Saved. Only the orientation tag changed — the picture is bit-for-bit original.');
	});

	$('#save-lut').addEventListener('click', () => {
		const lut = GH4Look.buildLUT(state.look, 33);
		const src = state.look.input === 'vlog' ? 'VLogL' : 'Rec709';
		const title = `GH4 ${src} to Alexa-style 709`;
		download(new Blob([GH4Look.lutToCube(lut, title)], { type: 'text/plain' }), `GH4_${src}_AlexaStyle.cube`);
	});

	let audioCtx, audioDest;
	function pickMime() {
		const opts = [
			'video/mp4;codecs=avc1.640028,mp4a.40.2',
			'video/mp4',
			'video/webm;codecs=vp9,opus',
			'video/webm',
		];
		return opts.find((m) => window.MediaRecorder && MediaRecorder.isTypeSupported(m)) || '';
	}

	$('#export').addEventListener('click', async () => {
		if (state.exporting || !video.duration) return;
		if (!window.MediaRecorder || !canvas.captureStream) {
			setStatus("This browser can't record video. Use the LUT + vertical copy instead.", true);
			return;
		}
		state.exporting = true;
		$('#export').disabled = true;
		const bar = $('#progress');
		bar.classList.remove('hidden');

		video.pause();
		sizeCanvas(1920);
		const stream = canvas.captureStream(30);
		try {
			if (!audioCtx) {
				audioCtx = new AudioContext();
				audioDest = audioCtx.createMediaStreamDestination();
				audioCtx.createMediaElementSource(video).connect(audioDest);
			}
			await audioCtx.resume();
			audioDest.stream.getAudioTracks().forEach((t) => stream.addTrack(t));
		} catch (e) {
			/* no audio track — export picture only */
		}

		const mime = pickMime();
		const rec = new MediaRecorder(stream, mime ? { mimeType: mime, videoBitsPerSecond: 16e6 } : {});
		const chunks = [];
		rec.ondataavailable = (e) => e.data.size && chunks.push(e.data);
		const done = new Promise((r) => (rec.onstop = r));

		video.currentTime = 0;
		await new Promise((r) => video.addEventListener('seeked', r, { once: true }));
		video.muted = false; // audio goes only into the recorder graph, not the speakers
		const tick = setInterval(() => {
			bar.firstElementChild.style.width = (100 * video.currentTime) / video.duration + '%';
			setStatus('Exporting… ' + fmt(video.currentTime) + ' / ' + fmt(video.duration));
		}, 250);
		rec.start(1000);
		await video.play();
		await new Promise((r) => video.addEventListener('ended', r, { once: true }));
		rec.stop();
		await done;
		clearInterval(tick);

		video.muted = true;
		state.exporting = false;
		$('#export').disabled = false;
		bar.classList.add('hidden');
		sizeCanvas(1280);
		draw();

		const type = rec.mimeType || mime || 'video/webm';
		const { stem } = baseName();
		download(new Blob(chunks, { type }), stem + '_alexa_look' + (type.includes('mp4') ? '.mp4' : '.webm'));
		setStatus('Export finished.');
	});

	// ---------------- boot ----------------
	if (!gl) {
		setStatus('WebGL2 is not available, so there is no live preview. The vertical tag and LUT still work.', true);
	} else {
		initGL();
	}
	syncControls();
})();
