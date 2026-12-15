/*
    Copyright (c) 2022 Alethea Katherine Flowers.
    Published under the standard MIT License.
    Full text available at: https://opensource.org/licenses/MIT
*/

import { BBox, Vec2 } from "../../base/math";
import { Circle, Color, Polyline } from "../../graphics";
import { Logger } from "../../base/log";
import {
    DrawingSheet,
    type DrawingSheetDocument,
    type BaseTheme,
} from "../../kicad";
import { DrawingSheetPainter } from "../drawing-sheet/painter";
import { Grid } from "./grid";
import type { DocumentPainter, PaintableDocument } from "./painter";
import { ViewLayerNames, type ViewLayerSet } from "./view-layers";
import { Viewer } from "./viewer";
import { later } from "../../base/async";

const log = new Logger("kicanvas:viewer");

type ViewableDocument = DrawingSheetDocument &
    PaintableDocument & { filename: string };

export abstract class DocumentViewer<
    DocumentT extends ViewableDocument,
    PainterT extends DocumentPainter,
    ViewLayerSetT extends ViewLayerSet,
    ThemeT extends BaseTheme,
> extends Viewer {
    public document: DocumentT;
    public drawing_sheet: DrawingSheet;
    declare public layers: ViewLayerSetT;
    public theme: ThemeT;

    protected painter: PainterT;
    protected grid: Grid;

    constructor(
        canvas: HTMLCanvasElement,
        interactive: boolean,
        theme: ThemeT,
    ) {
        super(canvas, interactive);
        this.theme = theme;
    }

    protected abstract create_painter(): PainterT;
    protected abstract create_layer_set(): ViewLayerSetT;
    protected get grid_origin(): Vec2 {
        return new Vec2(0, 0);
    }

    override async load(src: DocumentT) {
        await this.setup_finished;

        if (this.document == src) {
            return;
        }

        log.info(`Loading ${src.filename} into viewer`);

        this.document = src;
        this.paint();

        // Wait for a valid viewport size
        later(async () => {
            log.info("Waiting for viewport");
            await this.viewport.ready;
            this.viewport.bounds = this.drawing_sheet.page_bbox.grow(50);

            // Position the camera and draw the scene.
            log.info("Positioning camera");
            this.zoom_to_page();

            // Mark the viewer as loaded and notify event listeners
            this.resolve_loaded(true);

            // Deselect any selected items.
            if (this.selected) {
                this.selected = null;
            }

            // Draw
            this.draw();
        });
    }

    public override paint() {
        if (!this.document) {
            return;
        }

        // Update the renderer's background color to match the theme.
        this.renderer.background_color = this.theme.background;

        // Load the default drawing sheet.
        log.info("Loading drawing sheet");
        if (!this.drawing_sheet) {
            this.drawing_sheet = DrawingSheet.default();
        }
        this.drawing_sheet.document = this.document;

        // Setup graphical layers
        log.info("Creating layers");
        this.disposables.disposeAndRemove(this.layers);
        this.layers = this.disposables.add(this.create_layer_set());

        // Paint the board
        log.info("Painting items");
        this.painter = this.create_painter();
        this.painter.paint(this.document);

        // Paint the drawing sheet
        log.info("Painting drawing sheet");
        new DrawingSheetPainter(this.renderer, this.layers, this.theme).paint(
            this.drawing_sheet,
        );

        // Create the grid
        log.info("Painting grid");
        this.grid = new Grid(
            this.renderer,
            this.viewport.camera,
            this.layers.by_name(ViewLayerNames.grid)!,
            this.grid_origin,
            this.theme.grid,
            this.theme.grid_axes,
        );
    }

    public override zoom_to_page() {
        this.viewport.camera.bbox = this.drawing_sheet.page_bbox.grow(10);
        this.draw();
    }

    public override draw(): void {
        if (!this.viewport) {
            return;
        }

        this.grid?.update();

        super.draw();
    }

    #markers: { x: number; y: number; severity: string }[] = [];
    #focused: { x: number; y: number; severity: string } | null = null;

    /**
     * Draws a ring at each check result (FART: DRC/ERC markers).
     */
    public show_markers(markers: { x: number; y: number; severity: string }[]) {
        this.#markers = markers;
        this.#focused = null;
        this.paint_markers();
    }

    /**
     * Zooms to a check result and rings it (FART). It doesn't select anything,
     * because the apps' panels expect selections to be footprints or symbols.
     */
    public focus_point(x: number, y: number, severity = "error") {
        const r = this.marker_radius;
        this.#focused = { x, y, severity };
        this.viewport.camera.bbox = new BBox(x, y, 0, 0).grow(r * 20);
        this.paint_markers();
    }

    protected paint_markers() {
        const layer = this.layers.markers;
        layer.clear();
        const r = this.marker_radius;
        const ring = (x: number, y: number, radius: number, color: Color) => {
            const points = [];
            for (let i = 0; i <= 32; i++) {
                const a = (i / 32) * Math.PI * 2;
                points.push(
                    new Vec2(
                        x + Math.cos(a) * radius,
                        y + Math.sin(a) * radius,
                    ),
                );
            }
            this.renderer.line(new Polyline(points, radius * 0.25, color));
        };
        if (this.#markers.length > 0 || this.#focused) {
            this.renderer.start_layer(layer.name);
            for (const { x, y, severity } of this.#markers) {
                const color = this.marker_color(severity);
                this.renderer.circle(
                    new Circle(new Vec2(x, y), r * 0.35, color),
                );
                ring(x, y, r, color);
            }
            if (this.#focused) {
                const { x, y, severity } = this.#focused;
                ring(x, y, r * 2.2, this.marker_color(severity));
            }
            layer.graphics = this.renderer.end_layer();
        }
        this.draw();
    }

    protected get marker_radius() {
        return Math.max(this.drawing_sheet.page_bbox.w * 0.003, 0.5);
    }

    protected abstract marker_color(severity: string): Color;

    public override select(item: BBox | null): void {
        // If value wasn't explicitly null and no item was found, give up.
        if (item != null && !(item instanceof BBox)) {
            throw new Error(
                `Unable to select item ${item}, could not find an object that matched.`,
            );
        }

        this.selected = item ?? null;
    }
}
