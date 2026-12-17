import { Color, type BatchedMesh, type Material, type Mesh, MeshStandardMaterial } from "three";
import type { Assembly, Section, SectionGraph } from "@3/physics/Assemblies";
import staticBatcher from "@3/render/StaticBatch";
import { game } from "@3/scene/Game";
import {
    SECTION_VIEW_HUE_STEP,
    SECTION_VIEW_HULL_BRICKS,
    SECTION_VIEW_HULL_COLOR,
    SECTION_VIEW_LIGHTNESS,
    SECTION_VIEW_LOOSE_COLOR,
    SECTION_VIEW_SATURATION,
} from "@3/config";

const _color = new Color();
const _white = new Color(1, 1, 1);

/**
 * A debug view that shows what is welded together: every section (bricks joined by fixed
 * connections, see physics/Assemblies) is drawn in one flat colour of its own.
 *
 * How the Falcon is drawn decides how this works. Its bricks live in BatchedMesh pages that share
 * one material per LDraw colour, so a brick's look cannot be changed through its material.
 * Instead each page's material is swapped for a single plain white one and every brick instance is
 * given a colour of its own through the batch's per-instance colour texture (BatchedMesh.setColorAt,
 * which multiplies with the material's white). Turning the view off swaps the original materials
 * back and sets every instance back to white, because that texture would otherwise tint the
 * original materials too.
 *
 * The few bricks no batch would take (made of several materials) draw themselves as meshes with an
 * array of materials; they get a flat material per section colour instead, and their own back.
 *
 * Sections change whenever bricks are shot off or a grab splits and re-merges an assembly. Every
 * such change drops the assembly's cached section graph (`assembly.graph = null`), so the view
 * only has to notice, once a frame while it is on, which assemblies have no graph or a graph
 * other than the one last painted, and recolour those. Nothing happens per frame otherwise.
 *
 * Colours: a section's hue comes from a stable key (the smallest entity id among its bricks) stepped
 * by the golden ratio, so a section keeps its colour while others around it come and go, and
 * neighbours created together land far apart on the colour wheel. Lightness cycles through three
 * values to separate sections the hue stepping happens to place close. The hull of a big assembly
 * is neutral grey (it would otherwise be a huge flat block of one random colour that hides the small
 * sections), and one-brick sections (loose debris, nothing welded to them) share one pale colour.
 */
class SectionView {
    private _on = false;
    /** Pages whose material has been swapped, and what it was. */
    private readonly _pages = new Map<BatchedMesh, Material | Material[]>();
    /** Self-drawing bricks whose material has been overridden, and what it was. */
    private readonly _meshes = new Map<Mesh, Material | Material[]>();
    /** The graph each assembly was last painted from. */
    private readonly _painted = new Map<Assembly, SectionGraph>();
    private readonly _plain = new MeshStandardMaterial({ color: 0xffffff, roughness: 0.55 });
    private readonly _flat = new Map<number, MeshStandardMaterial>();

    public get on(): boolean {
        return this._on;
    }

    /** Switches the view; returns whether it is on now. */
    public toggle(): boolean {
        this._on = !this._on;
        if (!this._on) this.restore();
        return this._on;
    }

    /** Once a frame: brings the view up to date with the assemblies. Free while it is off. */
    public update(): void {
        if (!this._on) return;
        const { assemblies } = game();

        // New pages (a stage was rebuilt) are taken over, pages that have been thrown away forgotten
        const live = new Set<BatchedMesh>(staticBatcher.livePages);
        let fresh = false;
        for (const page of live) {
            if (this._pages.has(page)) continue;
            this._pages.set(page, page.material);
            page.material = this._plain;
            fresh = true;
        }
        for (const page of [...this._pages.keys()]) if (!live.has(page)) this._pages.delete(page);
        // A page that was just taken over has white instances, so everything on it is repainted
        if (fresh) this._painted.clear();

        for (const assembly of assemblies.all) {
            if (assembly.graph && this._painted.get(assembly) === assembly.graph) continue;
            this.paint(assembly, assemblies.sectionGraph(assembly));
        }
        // Assemblies that have merged away or died
        if (this._painted.size > assemblies.all.size) {
            for (const assembly of this._painted.keys()) if (!assemblies.all.has(assembly)) this._painted.delete(assembly);
        }
    }

    /** The stage was rebuilt: everything this held is gone with it. The view stays on or off as it was. */
    public reset(): void {
        this._pages.clear();
        this._meshes.clear();
        this._painted.clear();
    }

    // ---- Painting ---------------------------------------------------------------------------

    private paint(assembly: Assembly, graph: SectionGraph): void {
        const hull = assembly.size >= SECTION_VIEW_HULL_BRICKS ? graph.root : null;
        for (const section of graph.sections) {
            this.colorOf(section, section === hull, _color);
            for (const brick of section.bricks) {
                if (brick.handle) {
                    // A page this view did not take over (it cannot happen, but a white-tinted
                    // original material would be worse than a missed brick) is left alone
                    if (this._pages.has(brick.handle.page.mesh)) brick.handle.page.mesh.setColorAt(brick.handle.instanceId, _color);
                } else {
                    this.overrideMesh(brick.mesh, _color);
                }
            }
        }
        this._painted.set(assembly, graph);
    }

    private colorOf(section: Section, hull: boolean, out: Color): Color {
        if (hull) return out.setHex(SECTION_VIEW_HULL_COLOR);
        if (section.bricks.length === 1) return out.setHex(SECTION_VIEW_LOOSE_COLOR);
        let key = Infinity;
        for (const brick of section.bricks) key = Math.min(key, brick.entity);
        const levels = SECTION_VIEW_LIGHTNESS;
        return out.setHSL(
            (key * SECTION_VIEW_HUE_STEP) % 1,
            SECTION_VIEW_SATURATION,
            levels[key % levels.length],
        );
    }

    private overrideMesh(mesh: Mesh, color: Color): void {
        if (!this._meshes.has(mesh)) this._meshes.set(mesh, mesh.material);
        const hex = color.getHex();
        let material = this._flat.get(hex);
        if (!material) {
            material = new MeshStandardMaterial({ color: hex, roughness: 0.55 });
            this._flat.set(hex, material);
        }
        mesh.material = material;
    }

    // ---- Back to normal ---------------------------------------------------------------------

    private restore(): void {
        for (const assembly of game().assemblies.all) {
            for (const brick of assembly.bricks) {
                const page = brick.handle?.page.mesh;
                if (brick.handle && page && this._pages.has(page)) page.setColorAt(brick.handle.instanceId, _white);
            }
        }
        for (const [page, material] of this._pages) page.material = material as BatchedMesh["material"];
        for (const [mesh, material] of this._meshes) mesh.material = material;
        this._pages.clear();
        this._meshes.clear();
        this._painted.clear();
    }
}

export default SectionView;
