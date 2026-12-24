/**
 * Model files as triangle soups on the server. STL, OBJ and PLY use the
 * viewer's own loaders. 3MF and STEP / IGES need browser features there
 * (DOMParser, a web worker), so they're read here instead.
 */
import { createRequire } from 'node:module';
import { Worker } from 'node:worker_threads';
import { strFromU8, unzipSync } from 'fflate';
import { BufferGeometry, Float32BufferAttribute, Matrix4, Vector3 } from 'three';
import { CAD_PARAMS, flattenCad } from '$lib/viewer/cad';
import type { PreviewFormat } from '$lib/viewer/formats';
import { loadModel } from '$lib/viewer/load-model';

/** A file that can't be read; `message` is safe to show. */
export class ModelError extends Error {}

const CAD_TIMEOUT_MS = 3 * 60_000;
/** Unpacked size limit for a 3MF, bytes. */
const MAX_UNPACKED = 400 * 1024 * 1024;

/** xyz per corner, three corners per triangle: mm, Z up, as designed. */
export async function readModel(bytes: Uint8Array<ArrayBuffer>, format: PreviewFormat): Promise<Float32Array<ArrayBuffer>> {
	let positions: Float32Array<ArrayBuffer>;
	try {
		if (format === '3mf') positions = read3mf(bytes);
		else if (format === 'step' || format === 'stp') positions = await readCad(bytes, 'step');
		else if (format === 'iges' || format === 'igs') positions = await readCad(bytes, 'iges');
		else positions = new Float32Array((await loadModel(new File([bytes], `model.${format}`), format)).getAttribute('position').array);
	} catch (err) {
		if (err instanceof ModelError) throw err;
		console.error('MCP: could not read a model', err);
		throw new ModelError(`Couldn't read this .${format} file. It may be damaged, or not really a .${format} file.`);
	}
	if (positions.length < 9) throw new ModelError('The file has no 3D geometry in it.');
	if (positions.length % 9 || !positions.every(Number.isFinite)) throw new ModelError('The model has invalid geometry.');
	return positions;
}

export function toGeometry(positions: Float32Array) {
	const geometry = new BufferGeometry();
	geometry.setAttribute('position', new Float32BufferAttribute(positions, 3));
	return geometry;
}

// ---------- STEP / IGES ----------

/** OpenCascade can take a while and may crash on odd files, so it gets its own thread. */
const CAD_THREAD = `
const { parentPort, workerData } = require('node:worker_threads');
require(workerData.module)().then((occt) => {
	const read = workerData.format === 'iges' ? occt.ReadIgesFile : occt.ReadStepFile;
	const result = read(workerData.bytes, workerData.params);
	parentPort.postMessage(result.success ? result.meshes.map((m) => ({
		attributes: { position: { array: Float64Array.from(m.attributes.position.array) } },
		index: { array: Uint32Array.from(m.index.array) }
	})) : []);
});`;

function readCad(bytes: Uint8Array, format: 'step' | 'iges') {
	return new Promise<Float32Array<ArrayBuffer>>((resolve, reject) => {
		const module = createRequire(import.meta.url).resolve('occt-import-js');
		const worker = new Worker(CAD_THREAD, { eval: true, workerData: { module, bytes, format, params: CAD_PARAMS } });
		const timer = setTimeout(() => {
			reject(new ModelError('This CAD file is too complex to open here. Use the Forge website instead.'));
			void worker.terminate();
		}, CAD_TIMEOUT_MS);
		worker.once('message', (meshes: Parameters<typeof flattenCad>[0]) => {
			if (meshes.length) resolve(flattenCad(meshes));
			else reject(new ModelError(`Couldn't read this ${format.toUpperCase()} file. Re-export it from your CAD software.`));
			void worker.terminate();
		});
		worker.once('error', reject);
		worker.once('exit', (code) => {
			clearTimeout(timer);
			reject(new Error(`CAD reader stopped (${code})`)); // No effect once settled.
		});
	});
}

// ---------- 3MF ----------

const MM_PER_UNIT: Record<string, number> = { micron: 0.001, millimeter: 1, centimeter: 10, inch: 25.4, foot: 304.8, meter: 1000 };

type Placed = { path: string; id: string; transform: Matrix4 };
type Object3mf = { vertices: number[]; triangles: number[]; components: Placed[] };
type Model3mf = { unit: number; objects: Map<string, Object3mf>; items: Placed[] };

/** Every placed object of a 3MF, including parts kept in separate files (as Bambu Studio and OrcaSlicer do). */
function read3mf(bytes: Uint8Array): Float32Array<ArrayBuffer> {
	let unpacked = 0;
	const files = unzipSync(bytes, {
		filter: (f) => {
			if (!/\.(model|rels)$/i.test(f.name)) return false;
			unpacked += f.originalSize;
			if (unpacked > MAX_UNPACKED) throw new ModelError('This 3MF is too large to open here.');
			return true;
		}
	});
	const xml = (path: string) => {
		const key = path.replace(/^\//, '').toLowerCase();
		const name = Object.keys(files).find((n) => n.toLowerCase() === key);
		return name === undefined ? null : strFromU8(files[name]);
	};

	const start = [...(xml('_rels/.rels') ?? '').matchAll(/<Relationship\b[^>]*>/g)].map(([tag]) => attributes(tag)).find((a) => a.Type?.endsWith('/3dmodel'));
	const root = start?.Target ?? '/3D/3dmodel.model';
	const models = new Map<string, Model3mf>();
	const model = (path: string) => {
		let m = models.get(path);
		if (!m) {
			const text = xml(path);
			if (text === null) throw new ModelError('The 3MF is missing one of its parts.');
			models.set(path, (m = parseModel(text, path)));
		}
		return m;
	};

	const chunks: Float32Array[] = [];
	const v = new Vector3();
	const place = ({ path, id, transform }: Placed, parent: Matrix4, depth: number) => {
		const object = model(path).objects.get(id);
		if (!object || depth > 16) throw new ModelError('The 3MF is not valid.');
		const matrix = parent.clone().multiply(transform);
		const out = new Float32Array(object.triangles.length * 3);
		object.triangles.forEach((i, k) => v.fromArray(object.vertices, i * 3).applyMatrix4(matrix).toArray(out, k * 3));
		chunks.push(out);
		for (const c of object.components) place(c, matrix, depth + 1);
	};
	const main = model(root);
	const scale = new Matrix4().makeScale(main.unit, main.unit, main.unit);
	for (const item of main.items) place(item, scale, 0);

	const all = new Float32Array(chunks.reduce((n, c) => n + c.length, 0));
	let at = 0;
	for (const c of chunks) {
		all.set(c, at);
		at += c.length;
	}
	return all;
}

function parseModel(xml: string, path: string): Model3mf {
	const objects = new Map<string, Object3mf>();
	const items: Placed[] = [];
	const unit = MM_PER_UNIT[attributes(/<(?:\w+:)?model\b[^>]*>/.exec(xml)?.[0] ?? '').unit ?? 'millimeter'];
	if (!unit) throw new ModelError('The 3MF uses an unknown unit.');
	let object: Object3mf | null = null;
	for (const [tag, name] of xml.matchAll(/<(?:\w+:)?(object|vertex|triangle|component|item)\b[^>]*>/g)) {
		const a = attributes(tag);
		const placed = (): Placed => ({ path: a.path ?? path, id: a.objectid, transform: matrixOf(a.transform) });
		if (name === 'object') objects.set(a.id, (object = { vertices: [], triangles: [], components: [] }));
		else if (name === 'vertex') object?.vertices.push(+a.x, +a.y, +a.z);
		else if (name === 'triangle') object?.triangles.push(+a.v1, +a.v2, +a.v3);
		else if (name === 'component') object?.components.push(placed());
		else items.push(placed());
	}
	return { unit, objects, items };
}

/** A tag's attributes, without namespace prefixes. */
function attributes(tag: string): Record<string, string> {
	const out: Record<string, string> = {};
	for (const m of tag.matchAll(/([\w]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) out[m[1]] = m[2] ?? m[3];
	return out;
}

/** 3MF's twelve numbers: three basis rows, then the translation. */
function matrixOf(text: string | undefined) {
	const m = new Matrix4();
	if (!text) return m;
	const n = text.trim().split(/\s+/).map(Number);
	if (n.length !== 12 || !n.every(Number.isFinite)) throw new ModelError('The 3MF is not valid.');
	return m.set(n[0], n[3], n[6], n[9], n[1], n[4], n[7], n[10], n[2], n[5], n[8], n[11], 0, 0, 0, 1);
}
