/// <reference lib="webworker" />
import occtimportjs, { type Occt } from 'occt-import-js';
import wasmUrl from 'occt-import-js/dist/occt-import-js.wasm?url';
import { CAD_PARAMS, flattenCad } from './cad';

export type CadRequest = { id: number; format: 'step' | 'iges'; buffer: ArrayBuffer };
export type CadResponse = { id: number; positions: Float32Array } | { id: number; error: string };

let occt: Promise<Occt> | null = null;

self.onmessage = async (e: MessageEvent<CadRequest>) => {
	const { id, format, buffer } = e.data;
	try {
		occt ??= occtimportjs({ locateFile: () => wasmUrl });
		const lib = await occt;
		const content = new Uint8Array(buffer);
		const result = format === 'iges' ? lib.ReadIgesFile(content, CAD_PARAMS) : lib.ReadStepFile(content, CAD_PARAMS);
		if (!result.success || result.meshes.length === 0) throw new Error(`Couldn't read this ${format.toUpperCase()} file`);

		const positions = flattenCad(result.meshes);
		self.postMessage({ id, positions } satisfies CadResponse, [positions.buffer]);
	} catch (err) {
		self.postMessage({ id, error: (err as Error).message || 'Could not read this CAD file' } satisfies CadResponse);
	}
};
