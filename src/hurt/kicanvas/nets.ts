import { Vec2 } from "./base/math";
import { KicadSch } from "./kicad";
import * as schematic_items from "./kicad/schematic";
import { PinPainter } from "./viewers/schematic/painters/pin";
import { get_symbol_transform } from "./viewers/schematic/painters/symbol";
import type { SchPin } from "../pcb/model";

// Nets across a KiCad schematic's sheet instances, worked out as KiCad does: wires join where an end, a junction, a
// label, a pin or a sheet pin lies on them, labels of one name join within a sheet, global labels and power symbols
// join everywhere, and a hierarchical label joins the matching pin on its sheet's symbol in the parent.

export interface SheetPage {
    sch: KicadSch;
    path: string;
    // Sheet names from the root down, for naming the nets of local labels as KiCad does.
    names: string[];
}

export interface SheetNets {
    items: Map<unknown, number>;
    pins: SchPin[];
}

const EPS = 0.001;

class Union {
    parent: number[] = [];
    add() {
        this.parent.push(this.parent.length);
        return this.parent.length - 1;
    }
    find(a: number): number {
        while (this.parent[a] !== a) {
            this.parent[a] = this.parent[this.parent[a]!]!;
            a = this.parent[a]!;
        }
        return a;
    }
    join(a: number, b: number) {
        const ra = this.find(a);
        const rb = this.find(b);
        if (ra !== rb) this.parent[rb] = ra;
    }
}

function onSegment(p: Vec2, a: Vec2, b: Vec2) {
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const len = dx * dx + dy * dy;
    const t =
        len === 0
            ? 0
            : Math.max(
                  0,
                  Math.min(1, ((p.x - a.x) * dx + (p.y - a.y) * dy) / len),
              );
    return Math.hypot(a.x + dx * t - p.x, a.y + dy * t - p.y) < EPS;
}

const key = (p: Vec2) => `${Math.round(p.x * 1000)},${Math.round(p.y * 1000)}`;

interface Name {
    text: string;
    rank: number;
}

export function schematicNets(pages: SheetPage[]): {
    nets: string[];
    sheets: SheetNets[];
} {
    const uf = new Union();
    const names = new Map<number, Name[]>();
    const pinsOf = new Map<
        number,
        { ref: string; number: string; name: string }[]
    >();
    const globals = new Map<string, number>();
    const sheetPins = new Map<string, number>();
    const hierLabels: { path: string; name: string; node: number }[] = [];
    const perPage: {
        items: Map<unknown, number>;
        pins: (SchPin & { node: number })[];
    }[] = [];

    const named = (node: number, text: string, rank: number) => {
        const list = names.get(node);
        if (list) list.push({ text, rank });
        else names.set(node, [{ text, rank }]);
    };
    const global = (node: number, text: string, rank = 3) => {
        const other = globals.get(text);
        if (other === undefined) globals.set(text, node);
        else uf.join(other, node);
        named(node, text, rank);
    };

    for (const page of pages) {
        const { sch } = page;
        sch.update_hierarchical_data(page.path || undefined);
        const items = new Map<unknown, number>();
        const pins: (SchPin & { node: number })[] = [];
        const wires: { node: number; a: Vec2; b: Vec2 }[] = [];
        const points: { node: number; at: Vec2; kind: string }[] = [];
        const locals = new Map<string, number>();
        const prefix = page.names.length ? `/${page.names.join("/")}/` : "/";

        // With no bus entries to tap them, bus lines can only be joining pins the way wires do.
        const lines = sch.bus_entries.length
            ? sch.wires
            : [...sch.wires, ...sch.buses];
        for (const wire of lines) {
            const node = uf.add();
            items.set(wire, node);
            for (let i = 1; i < wire.pts.length; i++)
                wires.push({ node, a: wire.pts[i - 1]!, b: wire.pts[i]! });
            const first = wire.pts[0];
            const last = wire.pts[wire.pts.length - 1];
            if (first) points.push({ node, at: first, kind: "end" });
            if (last) points.push({ node, at: last, kind: "end" });
        }
        for (const junction of sch.junctions) {
            const node = uf.add();
            items.set(junction, node);
            points.push({ node, at: junction.at.position, kind: "junction" });
        }
        for (const label of sch.net_labels) {
            const node = uf.add();
            items.set(label, node);
            points.push({ node, at: label.at.position, kind: "label" });
            const text = label.shown_text;
            const other = locals.get(text);
            if (other === undefined) locals.set(text, node);
            else uf.join(other, node);
            named(node, prefix + text, 2);
        }
        for (const label of sch.global_labels) {
            const node = uf.add();
            items.set(label, node);
            points.push({ node, at: label.at.position, kind: "label" });
            global(node, label.shown_text, 4);
        }
        for (const label of sch.hierarchical_labels) {
            const node = uf.add();
            items.set(label, node);
            points.push({ node, at: label.at.position, kind: "label" });
            hierLabels.push({ path: page.path, name: label.shown_text, node });
            named(node, prefix + label.shown_text, 1);
        }
        for (const sheet of sch.sheets) {
            for (const pin of sheet.pins) {
                const node = uf.add();
                items.set(pin, node);
                points.push({ node, at: pin.at.position, kind: "sheetpin" });
                sheetPins.set(`${page.path}/${sheet.uuid}|${pin.name}`, node);
            }
        }
        let part = -1;
        for (const symbol of sch.symbols.values()) {
            part++;
            let lib: schematic_items.LibSymbol;
            let transform: ReturnType<typeof get_symbol_transform>;
            try {
                lib = symbol.lib_symbol;
                transform = get_symbol_transform(symbol);
            } catch {
                continue;
            }
            const ref = symbol.reference;
            const power = lib.power;
            for (const pin of symbol.unit_pins) {
                let def: schematic_items.PinDefinition;
                try {
                    def = pin.definition;
                } catch {
                    continue;
                }
                if (!def) continue;
                const info = {
                    pin,
                    def,
                    position: def.at.position.copy(),
                    orientation: "right" as const,
                };
                PinPainter.apply_symbol_transformations(info, transform);
                const node = uf.add();
                items.set(pin, node);
                points.push({ node, at: info.position, kind: "pin" });
                // Only power inputs make global nets, so a PWR_FLAG's power output joins nothing by name.
                if (power) {
                    if (def.type === "power_in")
                        global(node, symbol.value || def.name.text);
                } else {
                    // A hidden power input joins every net of its name, as a power symbol does.
                    if (def.hide && def.type === "power_in" && def.name.text)
                        global(node, def.name.text);
                    pinsOf.set(node, [
                        {
                            ref,
                            number: def.number.text,
                            name:
                                def.name.text && def.name.text !== "~"
                                    ? def.name.text
                                    : "",
                        },
                    ]);
                    pins.push({
                        part,
                        number: def.number.text,
                        name:
                            def.name.text &&
                            def.name.text !== "~" &&
                            def.name.text !== def.number.text
                                ? def.name.text
                                : undefined,
                        x: info.position.x,
                        y: info.position.y,
                        node,
                    });
                }
            }
        }

        const byPoint = new Map<string, number>();
        for (const p of points) {
            const k = key(p.at);
            const other = byPoint.get(k);
            if (other === undefined) byPoint.set(k, p.node);
            else uf.join(other, p.node);
            // Junctions, labels and sheet pins join a wire anywhere along it; wire ends and pins only meet at points.
            if (p.kind === "end" || p.kind === "pin") continue;
            for (const w of wires)
                if (w.node !== p.node && onSegment(p.at, w.a, w.b))
                    uf.join(w.node, p.node);
        }
        perPage.push({ items, pins });
    }

    for (const label of hierLabels) {
        const sheetPin = sheetPins.get(`${label.path}|${label.name}`);
        if (sheetPin !== undefined) uf.join(sheetPin, label.node);
    }

    // One name per net, in KiCad's order: a global label, a power pin, a local label nearest the root, a hierarchical
    // label, then one from its pins.
    const best = new Map<number, Name & { depth: number }>();
    const depthOf = (text: string) => text.split("/").length;
    for (const [node, list] of names) {
        const root = uf.find(node);
        for (const n of list) {
            const current = best.get(root);
            const depth = depthOf(n.text);
            if (
                !current ||
                n.rank > current.rank ||
                (n.rank === current.rank &&
                    (depth < current.depth ||
                        (depth === current.depth && n.text < current.text)))
            )
                best.set(root, { ...n, depth });
        }
    }
    // KiCad names a net with no label after one of its pins, preferring pins that have names, and calls a net with
    // only one pin unconnected.
    const pinNames = new Map<
        number,
        { text: string; lone: string; named: boolean }
    >();
    const pinCount = new Map<number, number>();
    for (const [node, list] of pinsOf) {
        const root = uf.find(node);
        for (const p of list) {
            pinCount.set(root, (pinCount.get(root) ?? 0) + 1);
            const name = p.name && p.name !== p.number ? p.name : "";
            const text = `Net-(${p.ref}-${name || `Pad${p.number}`})`;
            const lone = `unconnected-(${p.ref}-${name ? `${name}-` : ""}Pad${p.number})`;
            const named = Boolean(name);
            const current = pinNames.get(root);
            if (
                !current ||
                (!current.named && named) ||
                (current.named === named && text < current.text)
            )
                pinNames.set(root, { text, lone, named });
        }
    }

    const nets: string[] = [];
    const netIndex = new Map<number, number>();
    const netOf = (node: number) => {
        const root = uf.find(node);
        let index = netIndex.get(root);
        if (index === undefined) {
            index = nets.length;
            const pin = pinNames.get(root);
            nets.push(
                best.get(root)?.text ??
                    (pin && (pinCount.get(root) === 1 ? pin.lone : pin.text)) ??
                    `Net-${index}`,
            );
            netIndex.set(root, index);
        }
        return index;
    };

    const sheets = perPage.map(({ items, pins }) => {
        const out = new Map<unknown, number>();
        for (const [item, node] of items) out.set(item, netOf(node));
        return {
            items: out,
            pins: pins.map(({ node, ...pin }) => ({
                ...pin,
                net: netOf(node),
            })),
        };
    });
    return { nets, sheets };
}
