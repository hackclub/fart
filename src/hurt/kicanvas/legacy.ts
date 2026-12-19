// KiCad 4 and 5 boards are S-expressions too, a little different from KiCad 6's: footprints are modules, arcs are a
// centre, a start and an angle, dimensions are drawn from their own pieces, and pad numbers and texts that look like
// numbers aren't quoted. This rewrites one into KiCad 6's form so KiCanvas reads it, keeping every token as written.

type Node = string | Node[];

export const KICAD6_BOARD = 20211014;

function tokenize(text: string): Node[] {
    const root: Node[] = [];
    const stack: Node[][] = [root];
    let i = 0;
    const n = text.length;
    while (i < n) {
        const c = text[i]!;
        if (c === "(") {
            const list: Node[] = [];
            stack[stack.length - 1]!.push(list);
            stack.push(list);
            i++;
        } else if (c === ")") {
            if (stack.length > 1) stack.pop();
            i++;
        } else if (c === '"') {
            let j = i + 1;
            while (j < n && text[j] !== '"') j += text[j] === "\\" ? 2 : 1;
            stack[stack.length - 1]!.push(text.slice(i, j + 1));
            i = j + 1;
        } else if (c === " " || c === "\n" || c === "\r" || c === "\t") {
            i++;
        } else {
            let j = i;
            while (j < n && !' \n\r\t()"'.includes(text[j]!)) j++;
            stack[stack.length - 1]!.push(text.slice(i, j));
            i = j;
        }
    }
    return root;
}

function serialize(node: Node): string {
    return typeof node === "string"
        ? node
        : `(${node.map(serialize).join(" ")})`;
}

const quote = (token: Node | undefined) =>
    typeof token !== "string" || token.startsWith('"')
        ? token
        : `"${token.replace(/\\/g, "\\\\").replace(/"/g, '\\"')}"`;

const head = (node: Node) => (Array.isArray(node) ? node[0] : undefined);
const child = (node: Node[], name: string) =>
    node.find((c) => Array.isArray(c) && c[0] === name) as Node[] | undefined;
const num = (token: Node | undefined) => Number(token);
const fmt = (v: number) => String(Math.round(v * 1e6) / 1e6);

// A KiCad 5 arc is its centre, the point it starts from and the angle it turns through, clockwise on the page.
function arc(node: Node[]) {
    const start = child(node, "start");
    const end = child(node, "end");
    const angle = child(node, "angle");
    if (!start || !end || !angle) return;
    const cx = num(start[1]);
    const cy = num(start[2]);
    const sx = num(end[1]);
    const sy = num(end[2]);
    const a = (num(angle[1]) * Math.PI) / 180;
    const at = (t: number) => {
        const dx = sx - cx;
        const dy = sy - cy;
        return [
            cx + dx * Math.cos(t) - dy * Math.sin(t),
            cy + dx * Math.sin(t) + dy * Math.cos(t),
        ] as const;
    };
    const [mx, my] = at(a / 2);
    const [ex, ey] = at(a);
    const rest = node.filter((c) => c !== start && c !== end && c !== angle);
    node.length = 0;
    node.push(
        rest[0]!,
        ["start", fmt(sx), fmt(sy)],
        ["mid", fmt(mx), fmt(my)],
        ["end", fmt(ex), fmt(ey)],
        ...rest.slice(1),
    );
}

// A dimension becomes the text and lines it draws.
function dimension(node: Node[]): Node[] {
    const layer = child(node, "layer");
    const width = child(node, "width");
    const out: Node[] = [];
    const text = child(node, "gr_text");
    if (text) out.push(text);
    for (const name of [
        "feature1",
        "feature2",
        "crossbar",
        "arrow1a",
        "arrow1b",
        "arrow2a",
        "arrow2b",
    ]) {
        const pts = child(child(node, name) ?? [], "pts");
        const xy = (pts ?? []).filter((p) => head(p) === "xy") as Node[][];
        for (let i = 1; i < xy.length; i++)
            out.push([
                "gr_line",
                ["start", xy[i - 1]![1]!, xy[i - 1]![2]!],
                ["end", xy[i]![1]!, xy[i]![2]!],
                ...(layer ? [layer] : []),
                ...(width ? [width] : []),
            ]);
    }
    return out;
}

function upgrade(node: Node[], zoneLayer?: Node[]) {
    const name = node[0];
    if (name === "module") {
        node[0] = "footprint";
        node[1] = quote(node[1])!;
    } else if (name === "pad" || name === "gr_text" || name === "net_name")
        node[1] = quote(node[1])!;
    else if (name === "fp_text") node[2] = quote(node[2])!;
    else if (name === "net" && node.length >= 3) node[2] = quote(node[2])!;
    else if (name === "host") node[0] = "generator";
    else if (name === "page") node[0] = "paper";
    else if (name === "gr_arc" || name === "fp_arc") arc(node);
    else if (name === "filled_polygon" && zoneLayer && !child(node, "layer"))
        node.splice(1, 0, zoneLayer);

    const layer = name === "zone" ? child(node, "layer") : undefined;
    for (let i = 0; i < node.length; i++) {
        const c = node[i]!;
        if (!Array.isArray(c)) continue;
        if (c[0] === "model" || c[0] === "net_class") {
            node.splice(i--, 1);
            continue;
        }
        if (c[0] === "dimension") {
            const parts = dimension(c);
            node.splice(i, 1, ...parts);
            i += parts.length - 1;
            for (const p of parts) if (Array.isArray(p)) upgrade(p);
            continue;
        }
        upgrade(c, layer ?? zoneLayer);
    }
}

export function boardVersion(text: string) {
    return Number(/\(version\s+(\d+)\)/.exec(text.slice(0, 400))?.[1] ?? 0);
}

export function upgradeBoard(text: string): string {
    const root = tokenize(text)[0];
    if (!Array.isArray(root) || root[0] !== "kicad_pcb") return text;
    const version = child(root, "version");
    if (version) version[1] = String(KICAD6_BOARD);
    upgrade(root);
    return serialize(root);
}
