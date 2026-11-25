#!/usr/bin/env node
/*
 * GH4 command-line tool — the engine behind the macOS right-click menu.
 *
 *   node gh4-cli.js rotate <file> <90|180|270|0>   lossless vertical tag
 *   node gh4-cli.js look   <file> [--rec709] [--cube file.cube]
 *                                                  bake the Alexa look (needs ffmpeg)
 *
 * `rotate` reuses the exact byte-patching from the web app (gh4-studio.js), so
 * it only rewrites the 36-byte display matrix — no re-encode, no quality loss.
 * `look` builds the same 3D LUT the browser previews (gh4-look.js) and applies
 * it with ffmpeg, so a baked clip matches what you saw on the page.
 */
'use strict';

const fs = require('fs');
const os = require('os');
const path = require('path');
const { execFileSync } = require('child_process');
const studio = require('./gh4-studio.js'); // { inspect, withRotation, matrixToRotation }
const look = require('./gh4-look.js'); // { buildLUT, lutToCube, DEFAULTS }

function fail(msg) {
	process.stderr.write('gh4: ' + msg + '\n');
	process.exit(1);
}

function outName(file, suffix, ext) {
	const dir = path.dirname(file);
	const base = path.basename(file);
	const dot = base.lastIndexOf('.');
	const stem = dot > 0 ? base.slice(0, dot) : base;
	const oldExt = dot > 0 ? base.slice(dot) : '.mov';
	return path.join(dir, stem + suffix + (ext || oldExt));
}

function blobOf(file) {
	// Node's Blob supports the lazy .slice()/.arrayBuffer() the parser uses.
	return new Blob([fs.readFileSync(file)]);
}

async function rotate(file, deg) {
	const rot = ((Number(deg) % 360) + 360) % 360;
	if (![0, 90, 180, 270].includes(rot)) fail('rotation must be 0, 90, 180 or 270');
	const blob = blobOf(file);
	const info = await studio.inspect(blob);
	const out = studio.withRotation(blob, info, rot);
	const buf = Buffer.from(await out.arrayBuffer());
	const dest = outName(file, rot ? '_vertical' + rot : '_landscape');
	fs.writeFileSync(dest, buf);
	return dest;
}

function hasFfmpeg() {
	try {
		execFileSync('ffmpeg', ['-version'], { stdio: 'ignore' });
		return true;
	} catch (e) {
		return false;
	}
}

function applyLook(file, opts) {
	if (!hasFfmpeg()) fail('ffmpeg not found. Install it (e.g. `brew install ffmpeg`) to bake the look.');

	let cubePath = opts.cube;
	let tmp = null;
	if (!cubePath) {
		const lut = look.buildLUT({ input: opts.rec709 ? 'rec709' : 'vlog' }, 33);
		tmp = path.join(os.tmpdir(), `gh4-${process.pid}.cube`);
		fs.writeFileSync(tmp, look.lutToCube(lut, 'GH4 Alexa-style'));
		cubePath = tmp;
	}

	const dest = outName(file, '_alexa', path.extname(file).toLowerCase() === '.mov' ? '.mov' : '.mp4');
	try {
		execFileSync(
			'ffmpeg',
			[
				'-y', '-i', file,
				// lut3d samples pixel values through the cube, same as the web shader
				'-vf', 'lut3d=' + cubePath + ':interp=tetrahedral',
				'-c:v', 'libx264', '-crf', '16', '-preset', 'medium', '-pix_fmt', 'yuv420p',
				'-c:a', 'copy', '-movflags', '+faststart',
				dest,
			],
			{ stdio: 'inherit' }
		);
	} finally {
		if (tmp) fs.unlinkSync(tmp);
	}
	return dest;
}

async function main() {
	const [cmd, file, ...rest] = process.argv.slice(2);
	if (!cmd || !file) fail('usage: gh4-cli.js rotate|look <file> [...]');
	if (!fs.existsSync(file)) fail('no such file: ' + file);

	if (cmd === 'rotate') {
		const deg = rest.find((a) => /^\d+$/.test(a)) || '90';
		process.stdout.write((await rotate(file, deg)) + '\n');
	} else if (cmd === 'look') {
		const cubeIdx = rest.indexOf('--cube');
		const opts = {
			rec709: rest.includes('--rec709'),
			cube: cubeIdx >= 0 ? rest[cubeIdx + 1] : null,
		};
		process.stdout.write(applyLook(file, opts) + '\n');
	} else {
		fail('unknown command: ' + cmd);
	}
}

main().catch((e) => fail(e.message));
