/** STEP / IGES tessellation shared by the browser's worker and the server, so both see the same mesh. */
import type { OcctParams } from 'occt-import-js';

/**
 * Fine enough that curved faces read smoothly and fillets tessellate into
 * steps well under the CNC sharp-corner threshold, without bloating the mesh.
 */
export const CAD_PARAMS: OcctParams = {
	linearUnit: 'millimeter',
	linearDeflectionType: 'bounding_box_ratio',
	linearDeflection: 0.001,
	angularDeflection: 0.3
};

type CadMesh = { attributes: { position: { array: ArrayLike<number> } }; index: { array: ArrayLike<number> } };

/** Meshes come back already placed in assembly coordinates; flatten to one triangle soup. */
export function flattenCad(meshes: CadMesh[]): Float32Array<ArrayBuffer> {
	let count = 0;
	for (const mesh of meshes) count += mesh.index.array.length;
	const positions = new Float32Array(count * 3);
	let o = 0;
	for (const mesh of meshes) {
		const pos = mesh.attributes.position.array;
		const index = mesh.index.array;
		for (let k = 0; k < index.length; k++) {
			const i = index[k];
			positions[o++] = pos[i * 3];
			positions[o++] = pos[i * 3 + 1];
			positions[o++] = pos[i * 3 + 2];
		}
	}
	return positions;
}
