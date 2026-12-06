/**
 * The few three.js classes the 3D workflow tree uses (components/WorkflowTree3D.tsx). three comes with
 * 3d-force-graph but ships no types, and @types/three is not a dependency, so this declares just what
 * the renderer touches (3d-force-graph's own declarations also read Scene, Camera, Light and the
 * renderer from here).
 */
declare module "three" {
	export const REVISION: string;
	export const SRGBColorSpace: string;
	export const TOUCH: { ROTATE: number; PAN: number; DOLLY_PAN: number; DOLLY_ROTATE: number };

	export interface Coords3 {
		x: number;
		y: number;
		z: number;
	}

	export class Vector2 {
		x: number;
		y: number;
		set(x: number, y: number): this;
	}
	export class Vector3 implements Coords3 {
		x: number;
		y: number;
		z: number;
		constructor(x?: number, y?: number, z?: number);
		set(x: number, y: number, z: number): this;
		distanceTo(v: Coords3): number;
	}
	export class Color {
		set(color: string | number): this;
	}

	export class Object3D {
		position: Vector3;
		scale: Vector3;
		renderOrder: number;
		visible: boolean;
		parent: Object3D | null;
		children: Object3D[];
		add(...objects: Object3D[]): this;
		remove(...objects: Object3D[]): this;
	}
	export class Scene extends Object3D {}
	export class Camera extends Object3D {}
	export class PerspectiveCamera extends Camera {
		fov: number;
		aspect: number;
	}
	export class Light extends Object3D {}
	export class AmbientLight extends Light {
		constructor(color?: number | string, intensity?: number);
	}

	export class Texture {
		colorSpace: string;
		needsUpdate: boolean;
		dispose(): void;
	}
	export class CanvasTexture extends Texture {
		constructor(canvas: HTMLCanvasElement);
	}

	export interface MaterialParameters {
		color?: string | number;
		transparent?: boolean;
		opacity?: number;
		depthTest?: boolean;
		depthWrite?: boolean;
		toneMapped?: boolean;
	}
	export class Material {
		transparent: boolean;
		opacity: number;
		needsUpdate: boolean;
		dispose(): void;
	}
	export class MeshBasicMaterial extends Material {
		color: Color;
		constructor(parameters?: MaterialParameters);
	}
	export class LineDashedMaterial extends Material {
		color: Color;
		dashSize: number;
		gapSize: number;
		constructor(parameters?: MaterialParameters & { dashSize?: number; gapSize?: number });
	}
	export class SpriteMaterial extends Material {
		map: Texture | null;
		constructor(parameters?: MaterialParameters & { map?: Texture; sizeAttenuation?: boolean });
	}

	export class BufferGeometry {
		setFromPoints(points: Coords3[]): this;
		dispose(): void;
	}
	export class Line extends Object3D {
		geometry: BufferGeometry;
		material: Material;
		constructor(geometry?: BufferGeometry, material?: Material);
		computeLineDistances(): this;
	}
	export class Sprite extends Object3D {
		material: SpriteMaterial;
		center: Vector2;
		constructor(material?: SpriteMaterial);
	}

	export interface WebGLRendererParameters {
		antialias?: boolean;
		alpha?: boolean;
		powerPreference?: string;
	}
	export class Renderer {}
	export class WebGLRenderer extends Renderer {
		domElement: HTMLCanvasElement;
		info: { render: { frame: number; calls: number } };
		dispose(): void;
		forceContextLoss(): void;
	}
}
