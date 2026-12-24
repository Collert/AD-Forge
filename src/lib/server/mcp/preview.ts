/**
 * An isometric picture of a part without a GPU, from the same angle as the
 * viewer's own thumbnail: the product image for designs saved through MCP, and
 * how Claude gets to see the model.
 */
import { crc32, deflateSync } from 'node:zlib';

/** Towards the camera, in printer coordinates (Z up); the viewer's `iso` preset. */
const VIEW = normalize([0.85, -1.15, 0.7]);
const RIGHT = normalize(cross([0, 0, 1], VIEW));
const UP = cross(VIEW, RIGHT);
const LIGHT = normalize([0.35, -0.6, 1]);
/** Samples per pixel along each side, for smooth edges. */
const SAMPLES = 2;

/** `positions`: three corners per triangle, mm, Z up. Returns a PNG with a transparent background. */
export function renderPreview(positions: Float32Array, hex: string, size = 512): Uint8Array<ArrayBuffer> {
	const n = size * SAMPLES;
	const color = [1, 3, 5].map((i) => parseInt(hex.slice(i, i + 2), 16)).map((c) => (Number.isFinite(c) ? c : 200));

	// Onto the screen plane: across, up, and towards the camera.
	const p = new Float32Array(positions.length);
	const min = [Infinity, Infinity];
	const max = [-Infinity, -Infinity];
	for (let i = 0; i < positions.length; i += 3) {
		const at = [positions[i], positions[i + 1], positions[i + 2]];
		p[i] = dot(at, RIGHT);
		p[i + 1] = -dot(at, UP);
		p[i + 2] = dot(at, VIEW);
		for (const k of [0, 1]) {
			min[k] = Math.min(min[k], p[i + k]);
			max[k] = Math.max(max[k], p[i + k]);
		}
	}
	const scale = (n * 0.9) / Math.max(max[0] - min[0], max[1] - min[1], 1e-6);
	const shift = [0, 1].map((k) => n / 2 - ((min[k] + max[k]) / 2) * scale);

	const depth = new Float32Array(n * n).fill(-Infinity);
	const shade = new Float32Array(n * n);
	for (let i = 0; i < p.length; i += 9) {
		const [ax, ay, az] = [p[i] * scale + shift[0], p[i + 1] * scale + shift[1], p[i + 2]];
		const [bx, by, bz] = [p[i + 3] * scale + shift[0], p[i + 4] * scale + shift[1], p[i + 5]];
		const [cx, cy, cz] = [p[i + 6] * scale + shift[0], p[i + 7] * scale + shift[1], p[i + 8]];
		const area = (bx - ax) * (cy - ay) - (by - ay) * (cx - ax);
		if (area === 0) continue;

		const o = positions;
		const normal = normalize(cross([o[i + 3] - o[i], o[i + 4] - o[i + 1], o[i + 5] - o[i + 2]], [o[i + 6] - o[i], o[i + 7] - o[i + 1], o[i + 8] - o[i + 2]]));
		// Lit as if facing the camera, so inside-out faces still look right.
		const facing = Math.sign(dot(normal, VIEW)) || 1;
		const light = 0.45 + 0.55 * Math.max(0, facing * dot(normal, LIGHT));

		const [x0, x1] = [Math.max(0, Math.floor(Math.min(ax, bx, cx))), Math.min(n - 1, Math.ceil(Math.max(ax, bx, cx)))];
		const [y0, y1] = [Math.max(0, Math.floor(Math.min(ay, by, cy))), Math.min(n - 1, Math.ceil(Math.max(ay, by, cy)))];
		for (let y = y0; y <= y1; y++) {
			for (let x = x0; x <= x1; x++) {
				const [sx, sy] = [x + 0.5, y + 0.5];
				const wa = ((bx - sx) * (cy - sy) - (by - sy) * (cx - sx)) / area;
				const wb = ((cx - sx) * (ay - sy) - (cy - sy) * (ax - sx)) / area;
				const wc = 1 - wa - wb;
				if (wa < 0 || wb < 0 || wc < 0) continue;
				const z = wa * az + wb * bz + wc * cz;
				if (z <= depth[y * n + x]) continue;
				depth[y * n + x] = z;
				shade[y * n + x] = light;
			}
		}
	}

	// Average the samples into pixels; each row starts with PNG filter type 0.
	const rows = new Uint8Array(size * (size * 4 + 1));
	for (let y = 0; y < size; y++) {
		for (let x = 0; x < size; x++) {
			let hits = 0;
			let light = 0;
			for (let s = 0; s < SAMPLES * SAMPLES; s++) {
				const at = (y * SAMPLES + Math.floor(s / SAMPLES)) * n + x * SAMPLES + (s % SAMPLES);
				if (depth[at] === -Infinity) continue;
				hits++;
				light += shade[at];
			}
			if (!hits) continue;
			const out = y * (size * 4 + 1) + 1 + x * 4;
			for (let k = 0; k < 3; k++) rows[out + k] = Math.min(255, (color[k] * light) / hits);
			rows[out + 3] = (255 * hits) / (SAMPLES * SAMPLES);
		}
	}
	return png(rows, size);
}

function png(rows: Uint8Array, size: number) {
	const header = Buffer.alloc(13);
	header.writeUInt32BE(size, 0);
	header.writeUInt32BE(size, 4);
	header.set([8, 6], 8); // 8 bits per channel, RGBA
	const chunk = (type: string, data: Uint8Array) => {
		const body = Buffer.concat([Buffer.from(type), data]);
		const ends = Buffer.alloc(8);
		ends.writeUInt32BE(data.length, 0);
		ends.writeUInt32BE(crc32(body), 4);
		return Buffer.concat([ends.subarray(0, 4), body, ends.subarray(4)]);
	};
	const signature = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);
	return new Uint8Array(Buffer.concat([signature, chunk('IHDR', header), chunk('IDAT', deflateSync(rows)), chunk('IEND', Buffer.alloc(0))]));
}

function dot(a: number[], b: number[]) {
	return a[0] * b[0] + a[1] * b[1] + a[2] * b[2];
}

function cross(a: number[], b: number[]) {
	return [a[1] * b[2] - a[2] * b[1], a[2] * b[0] - a[0] * b[2], a[0] * b[1] - a[1] * b[0]];
}

function normalize(a: number[]) {
	const len = Math.hypot(a[0], a[1], a[2]) || 1;
	return [a[0] / len, a[1] / len, a[2] / len];
}
