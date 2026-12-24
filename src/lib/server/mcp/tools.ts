/**
 * The admin MCP server's tools: get a customer's model in, quote it, and save
 * it to their library. They run the same code as the website's quote and
 * staff mode, so prices and saved designs are identical.
 */
import { readFile, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { z } from 'zod';
import {
	axisModes,
	defaults,
	fuzzySkinModes,
	infillPatterns,
	infillRange,
	layerHeightFor,
	machiningDefaults,
	machiningProfile,
	nozzles,
	priceTiers,
	processes,
	resinDefaults,
	resinQualities,
	shellCountRange,
	shellStrategies,
	supportPlacements,
	wallLoopOptions,
	type Catalog,
	type ColorOption,
	type Material,
	type Process
} from '$lib/catalog/config';
import type { PrintSettings } from '$lib/pricing/estimate';
import { tierUnitPrice } from '$lib/pricing/tiers';
import { getCatalog } from '$lib/server/catalog';
import { getFinalizedDesigns } from '$lib/server/designs';
import { finalizeQuote, FinalizeError } from '$lib/server/finalize';
import { SlicerError } from '$lib/server/slicer/orca';
import { createQuote, getQuote } from '$lib/server/slicer/quotes';
import { findFittingRotation, hullPoints } from '$lib/viewer/orient';
import { repairMesh } from '$lib/viewer/repair';
import { applyTransform, exportSTL, identityTransform, isIdentity, type ModelTransform } from '$lib/viewer/transform';
import { createUpload, getModel, readPositions, readSource, type ModelFacts } from './models';
import { renderPreview } from './preview';
import { toGeometry } from './read-model';

const PREVIEW_FILE = 'preview.png';
const NEUTRAL = '#B8BEC6';
const METHODS = ['fdm', 'sla', 'cnc'] as const;

/** A problem Claude can act on; its message goes back as the tool's result. */
class ToolError extends Error {}

const INSTRUCTIONS = `AD-Forge admin tools: quote customers' 3D models and save them to a customer's library for ordering.

Usual order:
1. start_model_upload gives a one-time upload link. If you have the model file and a shell, send it yourself with the curl command. Otherwise give the user the link, which opens a page to drop the file on. Never paste file contents into a tool call.
2. get_model confirms the file arrived and shows its size and a picture. Check that the size is plausible: files drawn in inches come in 25.4 times too small.
3. list_materials for material and colour names, then quote_model. Prices are in the store's currency, per unit.
4. upload_model_for_customer saves a quote to a customer's library as an orderable product. Confirm the customer's email, the part name and the price with the user first.`;

export function createMcpServer(admin: string, origin: string) {
	const server = new McpServer({ name: 'ad-forge-admin', title: 'AD-Forge Admin', version: '1.0.0' }, { instructions: INSTRUCTIONS });

	server.registerTool(
		'start_model_upload',
		{
			title: 'Start a model upload',
			description:
				'Get a one-time link for sending a 3D model file (STL, OBJ, 3MF, PLY, STEP, IGES; up to 100 MB) to AD-Forge. This does not save anything for a customer yet. Returns a model_id for get_model and quote_model.',
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: false }
		},
		() =>
			run(async () => {
				const upload = await createUpload();
				const url = `${origin}${upload.path}`;
				return result({
					model_id: upload.id,
					upload_url: url,
					expires_at: upload.expiresAt,
					from_a_shell: `curl -sS -H 'Content-Type: application/octet-stream' -T '<path to the file>' '${url}?name=<URL-encoded file name with its extension>'`,
					otherwise: 'Give the user upload_url to open in a browser and drop the file on, then call get_model once they say it is done. If curl cannot reach the site, use this too.'
				});
			})
	);

	server.registerTool(
		'get_model',
		{
			title: 'Get an uploaded model',
			description: 'Check whether a model file has arrived, and see its dimensions, volume, mesh problems, which machines it fits, and a picture of it.',
			inputSchema: { model_id: z.string() },
			annotations: { readOnlyHint: true, openWorldHint: false }
		},
		({ model_id }) =>
			run(async () => {
				const model = await getModel(model_id);
				if (!model) throw new ToolError('Unknown model_id. Models are kept for a day; start a new upload.');
				if (!model.facts) return result({ model_id, status: 'waiting_for_file' });
				const { facts } = model;
				return result(
					{
						model_id,
						status: 'ready',
						file_name: facts.fileName,
						size_mm: rounded(facts.size),
						volume_cm3: round(facts.volumeCm3),
						surface_cm2: round(facts.surfaceCm2),
						triangles: facts.triangles,
						open_edges: facts.openEdges,
						fits_as_oriented: Object.fromEntries(METHODS.map((id) => [id, fits(facts.size, processOf(id).bed)])),
						can_be_machined: isStep(facts) || 'CNC needs a STEP file',
						notes: meshNotes(facts)
					},
					renderPreview(await readPositions(model_id), NEUTRAL)
				);
			})
	);

	server.registerTool(
		'list_materials',
		{
			title: 'List materials',
			description: "The store's current materials, colours, prices and stock for a method: filaments for fdm ($ per gram), resins for sla ($ per ml), stock for cnc.",
			inputSchema: {
				method: z.enum(METHODS),
				search: z.string().optional().describe('Only materials whose name contains this')
			},
			annotations: { readOnlyHint: true, openWorldHint: true }
		},
		({ method, search }) =>
			run(async () => {
				const catalog = await getCatalog();
				const found = <T extends { name: string; label: string }>(list: T[]) =>
					list.filter((m) => !search || `${m.name} ${m.label}`.toLowerCase().includes(search.trim().toLowerCase()));
				if (method === 'cnc') {
					return result({
						default: catalog.defaults.stockId,
						materials: found(catalog.stockMaterials).map((m) => ({ id: m.id, name: m.label, specs: m.specs, in_stock: m.inStock, works_with: [m.pieces.length && 'three', m.bars.length && 'four'].filter(Boolean) }))
					});
				}
				if (method === 'sla') {
					return result({
						default: catalog.defaults.resinId,
						materials: found(catalog.resins).map((r) => ({ id: r.id, name: r.name, tensile: r.tensile, heat_deflection: r.heatDeflect, colors: r.pigments.map(colorInfo) }))
					});
				}
				return result({
					default: catalog.defaults.materialId,
					materials: found(filaments(catalog)).map((m) => ({ id: m.id, name: m.name, specs: m.specs, nozzles_mm: m.nozzles ?? 'any', colors: m.colors.map(colorInfo) }))
				});
			})
	);

	server.registerTool(
		'quote_model',
		{
			title: 'Quote a model',
			description:
				"Get an accurate price for an uploaded model, worked out exactly as on the website (FDM parts are really sliced, which can take a minute or more). Anything left out uses the website's default, and the result lists what was used. Nothing is saved to a customer. A quote is good for 24 hours.",
			inputSchema: {
				model_id: z.string(),
				method: z.enum(METHODS).describe('fdm: filament printing. sla: resin printing. cnc: machining, from a STEP file only'),
				name: z.string().max(120).optional().describe('Part name the customer will see. Default: the file name'),
				material: z.string().optional().describe('Material id or name from list_materials'),
				color: z.string().optional().describe('Colour name or id (fdm, sla). Default: the first one in stock'),
				quality: z.enum(['draft', 'standard', 'fine', 'ultra']).optional().describe('Layer height. fdm: draft, standard, fine. sla: draft, standard, ultra'),
				infill_percent: z.number().int().min(infillRange.min).max(infillRange.max).optional().describe('fdm'),
				infill_pattern: z.enum(idsOf(infillPatterns)).optional().describe('fdm'),
				nozzle_mm: z.number().optional().describe(`fdm: ${nozzles.map((n) => n.size).join(', ')}`),
				wall_loops: z.number().int().min(wallLoopOptions[0]).max(wallLoopOptions[wallLoopOptions.length - 1]).optional().describe('fdm'),
				top_layers: z.number().int().min(shellCountRange.min).max(shellCountRange.max).optional().describe('fdm'),
				bottom_layers: z.number().int().min(shellCountRange.min).max(shellCountRange.max).optional().describe('fdm'),
				supports: z.enum(idsOf(supportPlacements)).optional().describe('fdm'),
				soluble_support_interface: z.boolean().optional().describe('fdm: PVA between part and supports, for a clean underside'),
				ironing: z.boolean().optional().describe('fdm: smooth the top surfaces'),
				fuzzy_skin: z.enum(idsOf(fuzzySkinModes)).optional().describe('fdm: textured walls'),
				hollow: z.boolean().optional().describe('sla: 2 mm walls instead of solid'),
				axes: z.enum(idsOf(axisModes)).optional().describe('cnc: three (flat stock) or four (rotary, bar stock along X)'),
				rotation: z.object({ x: z.number(), y: z.number(), z: z.number() }).optional().describe('Degrees. Default: as designed, turned only if it would not fit otherwise'),
				scale: z.number().min(0.001).max(100).optional().describe('fdm, sla: 1 = as designed, 25.4 for a file drawn in inches'),
				repair_mesh: z.boolean().optional().describe('fdm, sla: close holes first. Use when open_edges is above 0')
			},
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: false, openWorldHint: true }
		},
		(input) => run(() => quoteModel(input))
	);

	server.registerTool(
		'upload_model_for_customer',
		{
			title: 'Upload a model for a customer',
			description:
				"Save a quoted model to a customer's AD-Forge library, as staff mode does on the website. This creates a live, unlisted store product at the quoted price that the customer can order. It cannot be undone from here, so confirm the email, name and price with the user first. Repeating it for the same quote returns the same design.",
			inputSchema: {
				quote_id: z.string().describe('From quote_model'),
				customer_email: z.email().describe('The email the customer signs in to the store with'),
				name: z.string().max(120).optional().describe('Part name the customer will see. Default: the name it was quoted with')
			},
			annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: true }
		},
		({ quote_id, customer_email, name }) =>
			run(async () => {
				const email = customer_email.trim().toLowerCase();
				const found = await getQuote(quote_id);
				if (!found) throw new ToolError('Unknown or expired quote_id. Quotes last 24 hours; quote the model again.');
				const existing = await getFinalizedDesigns(email);
				if (!existing.ok && existing.reason === 'not-configured') throw new ToolError('Saving designs is not set up on this server (SHOPIFY_ADMIN_DOMAIN and SHOPIFY_ADMIN_TOKEN).');

				const picture = await readFile(path.join(found.dir, PREVIEW_FILE)).then(
					(b) => new Uint8Array(b),
					() => null // Quoted on the website.
				);
				const title = name?.trim() || found.record.name;
				let design;
				try {
					design = await finalizeQuote(quote_id, email, title, picture);
				} catch (err) {
					if (err instanceof FinalizeError && err.status === 404) throw new ToolError('This quote was already saved for a different customer. Quote the model again to save it for this one.');
					throw err;
				}
				console.info(`MCP: ${admin} saved ${design.productId} (${design.fileName}) for ${email}`);
				return result({
					saved_for: email,
					price_per_unit: money(found.record.quote.total),
					file_name: design.fileName,
					product_id: design.productId,
					customer_sees_it_at: `${origin}/library`,
					notes: existing.ok && !existing.designs.length ? ['This is the first design saved for this email. Double-check the spelling with the user.'] : []
				});
			})
	);

	return server;
}

// ---------- Quoting ----------

type QuoteInput = {
	model_id: string;
	method: (typeof METHODS)[number];
	name?: string;
	material?: string;
	color?: string;
	quality?: 'draft' | 'standard' | 'fine' | 'ultra';
	infill_percent?: number;
	infill_pattern?: string;
	nozzle_mm?: number;
	wall_loops?: number;
	top_layers?: number;
	bottom_layers?: number;
	supports?: string;
	soluble_support_interface?: boolean;
	ironing?: boolean;
	fuzzy_skin?: string;
	hollow?: boolean;
	axes?: 'three' | 'four';
	rotation?: ModelTransform['rotation'];
	scale?: number;
	repair_mesh?: boolean;
};

/** Options that only mean something for some methods. */
const FDM_ONLY = ['infill_percent', 'infill_pattern', 'nozzle_mm', 'wall_loops', 'top_layers', 'bottom_layers', 'supports', 'soluble_support_interface', 'ironing', 'fuzzy_skin'] as const;
const NOT_FOR: Record<QuoteInput['method'], readonly (keyof QuoteInput)[]> = {
	fdm: ['hollow', 'axes'],
	sla: [...FDM_ONLY, 'axes'],
	cnc: [...FDM_ONLY, 'hollow', 'color', 'quality', 'scale', 'repair_mesh']
};

async function quoteModel(input: QuoteInput): Promise<CallToolResult> {
	const ignored = NOT_FOR[input.method].filter((k) => input[k] !== undefined);
	if (ignored.length) throw new ToolError(`Not available for ${input.method}: ${ignored.join(', ')}.`);
	const model = await getModel(input.model_id);
	if (!model) throw new ToolError('Unknown model_id. Models are kept for a day; start a new upload.');
	if (!model.facts) throw new ToolError('The model file has not arrived yet.');
	const { facts } = model;
	if (input.method === 'cnc' && !isStep(facts)) throw new ToolError(`CNC parts are machined from a STEP file, and this is a .${facts.format}. Ask for the .step file.`);

	const process = processOf(input.method);
	const catalog = await getCatalog();
	const choice = input.method === 'fdm' ? fdmChoice(input, catalog) : input.method === 'sla' ? slaChoice(input, catalog) : cncChoice(input, catalog);
	const notes = [...choice.notes];

	// The part as it will be made.
	let geometry = toGeometry(await readPositions(input.model_id));
	if (input.repair_mesh) {
		const repaired = repairMesh(geometry);
		geometry = repaired.geometry;
		const { holesFilled, openEdgesAfter } = repaired.report;
		notes.push(`Mesh repair closed ${holesFilled} hole(s); ${openEdgesAfter} open edges remain.`);
	} else if (input.method !== 'cnc') {
		notes.push(...meshNotes(facts));
	}
	const scale = input.scale ?? 1;
	const transform: ModelTransform = { rotation: input.rotation ?? identityTransform().rotation, scale: { x: scale, y: scale, z: scale } };
	if (!input.rotation) {
		const { rotary } = machiningProfile;
		const bed = input.axes === 'four' ? { x: rotary.length, y: rotary.diameter, z: rotary.diameter } : process.bed;
		const fit = findFittingRotation(hullPoints(geometry), transform, bed);
		if (fit.status === 'impossible') throw new ToolError(`The part does not fit the ${bed.x} × ${bed.y} × ${bed.z} mm ${process.badge} build volume in any orientation at this scale.`);
		if (fit.status === 'rotated') {
			transform.rotation = fit.rotation;
			notes.push('The part only fits when turned, so it was rotated. Check that this orientation suits the part.');
		}
	}

	const stl = new Uint8Array(await exportSTL(geometry, transform).arrayBuffer());
	const quote = await createQuote(
		{
			name: input.name?.trim() || facts.fileName.replace(/\.\w+$/, ''),
			processId: process.id,
			materialId: choice.materialId,
			colorId: choice.colorId,
			settings: choice.settings,
			transform
		},
		stl,
		catalog,
		input.method === 'cnc' ? await readSource(input.model_id, facts) : undefined
	);

	// Kept with the quote, for the product image if it's saved.
	const turned = isIdentity(transform) ? geometry : applyTransform(geometry, transform);
	const picture = renderPreview(turned.getAttribute('position').array as Float32Array, choice.hex);
	const saved = await getQuote(quote.id);
	if (saved) await writeFile(path.join(saved.dir, PREVIEW_FILE), picture);

	return result(
		{
			quote_id: quote.id,
			valid_until: quote.expiresAt,
			price_per_unit: money(quote.total),
			breakdown: { material: money(quote.materialCost), machine_time: money(quote.machineCost), setup: money(quote.setupFee) },
			volume_prices: priceTiers.map((t) => ({ quantity: t.label, price_per_unit: money(tierUnitPrice(quote.total, t, process.tierScale)) })),
			made_with: { method: process.title, ...choice.summary, rotation_deg: transform.rotation, scale },
			weight_g: round(quote.grams),
			resin_ml: quote.ml === undefined ? undefined : round(quote.ml),
			machine_hours: round(quote.hours),
			layers: quote.layers || undefined,
			stock: quote.stock,
			notes
		},
		picture
	);
}

type Choice = {
	materialId: string;
	colorId: string;
	hex: string;
	settings: unknown;
	summary: object;
	notes: string[];
};

function fdmChoice(input: QuoteInput, catalog: Catalog): Choice {
	const material = pickNamed(filaments(catalog), input.material ?? catalog.defaults.materialId, 'material');
	const color = pickColor(material.colors, input.color);
	if (input.quality === 'ultra') throw new ToolError('fdm qualities are draft, standard and fine.');
	const notes = stockNotes(color);

	// As in the configurator: a filament that can't use the default nozzle moves to the nearest it can.
	let nozzle = input.nozzle_mm ?? defaults.nozzle;
	if (input.nozzle_mm === undefined && material.nozzles && !material.nozzles.includes(nozzle)) {
		nozzle = [...material.nozzles].sort((a, b) => Math.abs(a - defaults.nozzle) - Math.abs(b - defaults.nozzle))[0];
		notes.push(`${material.name} is not approved for the ${defaults.nozzle} mm nozzle, so ${nozzle} mm was used.`);
	}
	if (input.soluble_support_interface && input.supports === 'none') throw new ToolError('A soluble support interface needs supports.');
	const quality = input.quality ?? defaults.qualityId;
	const settings: PrintSettings = {
		layerHeight: layerHeightFor(nozzle, quality),
		nozzle,
		wallLoops: input.wall_loops ?? defaults.wallLoops,
		topShells: input.top_layers ?? defaults.topShells,
		bottomShells: input.bottom_layers ?? defaults.bottomShells,
		wallSequence: defaults.wallSequence,
		detectThinWalls: defaults.detectThinWalls,
		infill: input.infill_percent ?? defaults.infill,
		infillPattern: input.infill_pattern ?? defaults.infillPattern,
		supportPlacement: input.supports ?? defaults.supportPlacement,
		overhangAngle: defaults.overhangAngle,
		supportInterface: input.soluble_support_interface ? 'soluble' : defaults.supportInterface,
		xyHoleCompensation: defaults.xyHoleCompensation,
		xyContourCompensation: defaults.xyContourCompensation,
		ironing: input.ironing ?? defaults.ironing,
		fuzzySkin: input.fuzzy_skin ?? defaults.fuzzySkin
	};
	return { materialId: material.id, colorId: color.id, hex: color.hex, settings, summary: { material: material.name, color: color.name, quality, ...settings }, notes };
}

function slaChoice(input: QuoteInput, catalog: Catalog): Choice {
	const resin = pickNamed(catalog.resins, input.material ?? catalog.defaults.resinId, 'resin');
	const color = pickColor(resin.pigments, input.color);
	const quality = resinQualities.find((q) => q.id === (input.quality ?? resinDefaults.qualityId));
	if (!quality) throw new ToolError(`sla qualities are ${resinQualities.map((q) => q.id).join(', ')}.`);
	const settings = { layerHeight: quality.layerHeight, hollow: input.hollow ?? shellStrategies.find((s) => s.id === resinDefaults.shellId)!.hollow };
	return { materialId: resin.id, colorId: color.id, hex: color.hex, settings, summary: { material: resin.name, color: color.name, quality: quality.id, ...settings }, notes: stockNotes(color) };
}

function cncChoice(input: QuoteInput, catalog: Catalog): Choice {
	const stock = pickNamed(catalog.stockMaterials, input.material ?? catalog.defaults.stockId, 'stock material');
	const settings = { axes: input.axes ?? machiningDefaults.axes };
	return {
		materialId: stock.id,
		colorId: stock.id,
		hex: stock.color,
		settings,
		summary: { material: stock.label, ...settings },
		notes: stock.inStock ? [] : ['This stock is not on hand and would be ordered in.']
	};
}

// ---------- Helpers ----------

/** Run a tool; problems Claude can fix come back as its result, anything else is logged and kept vague. */
async function run(work: () => Promise<CallToolResult>): Promise<CallToolResult> {
	try {
		return await work();
	} catch (err) {
		const known = err instanceof ToolError || err instanceof SlicerError || err instanceof FinalizeError;
		if (!known || (err instanceof SlicerError && err.detail)) console.error('MCP tool failed', err, err instanceof SlicerError ? err.detail : '');
		return { isError: true, content: [{ type: 'text', text: known ? err.message : 'Something went wrong on the server. The details are in its log.' }] };
	}
}

function result(data: object, png?: Uint8Array): CallToolResult {
	const content: CallToolResult['content'] = [{ type: 'text', text: JSON.stringify(data, null, 1) }];
	if (png) content.push({ type: 'image', data: Buffer.from(png).toString('base64'), mimeType: 'image/png' });
	return { content };
}

/** By id or exact name, else the only one whose name contains `wanted`. */
function pickNamed<T extends { id: string; name: string; label?: string }>(list: T[], wanted: string, what: string): T {
	const w = wanted.trim().toLowerCase();
	const names = (o: T) => [o.name, o.label ?? o.name].map((n) => n.toLowerCase());
	const byId = list.find((o) => o.id.toLowerCase() === w);
	if (byId) return byId;
	const exact = list.filter((o) => names(o).includes(w));
	const matches = exact.length ? exact : list.filter((o) => names(o).some((n) => n.includes(w)));
	if (matches.length === 1) return matches[0];
	const options = (matches.length ? matches : list).map((o) => `${o.label ?? o.name} (${o.id})`).join('; ');
	throw new ToolError(`${matches.length ? `"${wanted}" matches several options` : `No ${what} called "${wanted}"`}. Use the id of one of: ${options || 'none available'}`);
}

function pickColor(colors: ColorOption[], wanted: string | undefined) {
	return wanted === undefined ? (colors.find((c) => c.inStock) ?? colors[0]) : pickNamed(colors, wanted, 'colour');
}

function filaments(catalog: Catalog): Material[] {
	return [...new Map(catalog.materialCategories.flatMap((c) => c.materials).map((m) => [m.id, m])).values()];
}

function colorInfo(c: ColorOption) {
	return { name: c.name, price: c.price, in_stock: c.inStock, restock: c.restock };
}

function stockNotes(c: ColorOption) {
	return c.inStock ? [] : [`${c.name} is not on hand and would be ordered in${c.restock ? ` (manufacturer restock ${c.restock})` : ''}.`];
}

function meshNotes(facts: ModelFacts) {
	return facts.openEdges ? [`The mesh has ${facts.openEdges} open edges, which can throw off the price. Try repair_mesh when quoting.`] : [];
}

function processOf(id: string): Process {
	return processes.find((p) => p.id === id)!;
}

function idsOf<T extends string>(list: { id: T }[]) {
	return list.map((o) => o.id) as [T, ...T[]];
}

function isStep(facts: ModelFacts) {
	return facts.format === 'step' || facts.format === 'stp';
}

function fits(size: ModelFacts['size'], bed: Process['bed']) {
	return size.x <= bed.x && size.y <= bed.y && size.z <= bed.z;
}

function round(n: number) {
	return Math.round(n * 100) / 100;
}

function rounded(size: ModelFacts['size']) {
	return { x: round(size.x), y: round(size.y), z: round(size.z) };
}

function money(n: number) {
	return `$${n.toFixed(2)}`;
}
