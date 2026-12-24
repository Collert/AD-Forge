/**
 * Model files on their way to a quote through MCP. MCP tools only take text, so
 * a tool call hands out a one-time upload link, and the file goes there: sent
 * by Claude from a shell, or dropped on the link's page by a person.
 *
 * The link itself is the permission to upload, so it's random, lasts an hour
 * and takes one file. Models live in DATA_DIR/mcp/models/<id>/ for a day.
 */
import { randomUUID } from 'node:crypto';
import { mkdir, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { dataDir } from '$lib/server/slicer/quotes';
import { analyzeGeometry } from '$lib/viewer/analysis';
import { PREVIEWABLE_FORMATS, type PreviewFormat } from '$lib/viewer/formats';
import { defaults, processes } from '$lib/catalog/config';
import { hash, sameHash, secret } from './auth';
import { ModelError, readModel, toGeometry } from './read-model';

export const MAX_MODEL_BYTES = 100 * 1024 * 1024;
const LINK_MS = 3600_000;
const KEEP_MS = 24 * 3600_000;

const META = 'model.json';
const SOURCE = 'source';
const MESH = 'mesh.f32';

export type ModelFacts = {
	fileName: string;
	format: PreviewFormat;
	/** mm, as designed */
	size: { x: number; y: number; z: number };
	volumeCm3: number;
	surfaceCm2: number;
	triangles: number;
	openEdges: number;
};

type Record = { id: string; tokenHash: string; linkExpires: number; facts?: ModelFacts };

export class UploadError extends Error {
	constructor(
		readonly status: 404 | 409 | 413 | 422,
		message: string
	) {
		super(message);
	}
}

const modelsRoot = () => path.join(dataDir(), 'mcp', 'models');
const dirOf = (id: string) => path.join(modelsRoot(), id);

/** Start an upload. Returns the model's id and the path of its link. */
export async function createUpload() {
	await sweep();
	const id = randomUUID();
	const token = secret();
	const record: Record = { id, tokenHash: hash(token), linkExpires: Date.now() + LINK_MS };
	await mkdir(dirOf(id), { recursive: true });
	await save(record);
	return { id, path: `/mcp/upload/${id}/${token}`, expiresAt: new Date(record.linkExpires).toISOString() };
}

/** The upload a link is for. Throws an UploadError when the link is wrong, old or used. */
export async function openUpload(id: string, token: string): Promise<Record> {
	const record = await load(id);
	if (!record || !sameHash(record.tokenHash, token) || record.linkExpires < Date.now()) {
		throw new UploadError(404, 'This upload link is not valid or has expired. Ask Claude for a new one.');
	}
	if (record.facts) throw new UploadError(409, `${record.facts.fileName} was already uploaded with this link.`);
	return record;
}

const receiving = new Set<string>();

/** Store and read the file sent to a link. A file that can't be read leaves the link usable. */
export async function receiveModel(id: string, token: string, name: string, body: ReadableStream<Uint8Array> | null): Promise<ModelFacts> {
	const record = await openUpload(id, token);
	const fileName = name.split(/[\\/]/).pop()!.trim().slice(-120);
	const format = PREVIEWABLE_FORMATS.find((f) => fileName.toLowerCase().endsWith(`.${f}`));
	if (!format) throw new UploadError(422, `Unsupported file type. Use one of: ${PREVIEWABLE_FORMATS.map((f) => `.${f}`).join(', ')}.`);
	if (receiving.has(id)) throw new UploadError(409, 'A file is already being uploaded with this link.');
	receiving.add(id);
	try {
		const bytes = await collect(body);
		const positions = await readModel(bytes, format);
		const facts = measure(positions, fileName, format);
		await writeFile(path.join(dirOf(id), SOURCE), bytes);
		await writeFile(path.join(dirOf(id), MESH), new Uint8Array(positions.buffer, positions.byteOffset, positions.byteLength));
		await save({ ...record, facts });
		return facts;
	} catch (err) {
		if (err instanceof ModelError) throw new UploadError(422, err.message);
		throw err;
	} finally {
		receiving.delete(id);
	}
}

/** A model's facts; `facts` is missing until its file has arrived. Null when unknown or expired. */
export function getModel(id: string) {
	return load(id);
}

export async function readPositions(id: string): Promise<Float32Array<ArrayBuffer>> {
	const bytes = new Uint8Array(await readFile(path.join(dirOf(id), MESH)));
	return new Float32Array(bytes.buffer);
}

/** The file exactly as uploaded. */
export async function readSource(id: string, facts: ModelFacts) {
	return new File([new Uint8Array(await readFile(path.join(dirOf(id), SOURCE)))], facts.fileName);
}

function measure(positions: Float32Array, fileName: string, format: PreviewFormat): ModelFacts {
	const geometry = toGeometry(positions).rotateX(-Math.PI / 2); // The analysis is Y-up, like the viewer.
	const info = analyzeGeometry(geometry, fileName, processes[0].bed, defaults.overhangAngle);
	geometry.dispose();
	return { fileName, format, size: info.size, volumeCm3: info.volume, surfaceCm2: info.surfaceArea, triangles: info.triangles, openEdges: info.openEdges };
}

async function collect(body: ReadableStream<Uint8Array> | null): Promise<Uint8Array<ArrayBuffer>> {
	const chunks: Uint8Array[] = [];
	let size = 0;
	const reader = body?.getReader();
	while (reader) {
		const { done, value } = await reader.read();
		if (done) break;
		size += value.byteLength;
		if (size > MAX_MODEL_BYTES) {
			void reader.cancel().catch(() => {});
			throw new UploadError(413, `The model is over the ${MAX_MODEL_BYTES / 1024 / 1024} MB limit.`);
		}
		chunks.push(value);
	}
	if (!size) throw new UploadError(422, 'The file is empty.');
	const out = new Uint8Array(size);
	let at = 0;
	for (const c of chunks) {
		out.set(c, at);
		at += c.byteLength;
	}
	return out;
}

async function load(id: string): Promise<Record | null> {
	if (!/^[0-9a-f-]{36}$/.test(id)) return null;
	return readFile(path.join(dirOf(id), META), 'utf8').then(
		(text) => JSON.parse(text) as Record,
		() => null
	);
}

function save(record: Record) {
	return writeFile(path.join(dirOf(record.id), META), JSON.stringify(record));
}

async function sweep() {
	for (const id of await readdir(modelsRoot()).catch(() => [])) {
		const changed = (await stat(dirOf(id)).catch(() => null))?.mtimeMs ?? Date.now();
		if (Date.now() - changed > KEEP_MS) await rm(dirOf(id), { recursive: true, force: true });
	}
}
