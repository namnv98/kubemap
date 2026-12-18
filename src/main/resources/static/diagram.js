'use strict';
/*
 * Relationship diagrams in the info popovers (kind ⓘ in grid.js, field ⓘ in fielddocs.js).
 *
 *   graph = { nodes: [[kind, caption, row, col], …], edges: [[from, to, label, route?, style?], …] }
 *     from / to: node indexes; the arrow points at `to`.
 *     route: '' straight (same row / column) or an elbow leaving `from` sideways first ('h', the default for nodes on
 *            different rows and columns); 'v' leaves `from` from its top / bottom first; 'below' runs in a lane under
 *            the diagram (feedback loops, nodes on the same row that aren't neighbours).
 *     style: 'no' draws a dashed, muted arrow (not selected, blocked, removed).
 *   A plain `flow` ([[kind, caption, label, reverse]…], one row) is turned into a graph by kdGraph.
 *
 * Nodes are laid out by a CSS grid; arrows and their labels are drawn once the diagram is on screen (kdDraw), from
 * the boxes' real positions, so they follow the popover's width. Several arrows on one side of a box are spread out.
 */
function kdGraph(d) {
  if (d?.graph) return d.graph;
  if (!d?.flow?.length) return null;
  return { nodes: d.flow.map(([k, c], i) => [k, c, 0, i]),
    edges: d.flow.slice(1).map(([, , label, rev], i) => (rev ? [i + 1, i, label] : [i, i + 1, label])) };
}

/* the diagram's HTML (boxes); clickable: kind → sidebar key, for boxes that open their list */
function kdHtml(g, cur, clickable) {
  if (!g) return '';
  const cols = Math.max(...g.nodes.map(n => n[3])) + 1;
  const lane = g.edges.some(e => e[3] === 'below' || e[3] === 'wb');
  const boxes = g.nodes.map(([k, cap, r, c], i) => {
    const color = (typeof KINDS !== 'undefined' && (KINDS[k] || KNOWN_CR[k]))?.color || 'var(--accent)';
    const label = (typeof KINDS !== 'undefined' && (KINDS[k] || KNOWN_CR[k]))?.label || k;
    const tab = clickable?.get?.(k);
    const inner = `<span class="kd-ic">${typeof icon === 'function' ? icon(k) : ''}</span><b>${esc(label)}</b>${cap ? `<small>${esc(cap)}</small>` : ''}`;
    const attrs = `data-i="${i}" style="grid-row:${r + 1};grid-column:${c + 1};--c:${color}"`;
    return tab && k !== cur ? `<button class="kd-n" data-kgo="${esc(tab)}" ${attrs} title="Xem danh sách ${esc(k)}">${inner}</button>`
      : `<span class="kd-n ${k === cur ? 'cur' : ''}" ${attrs}>${inner}</span>`;
  }).join('');
  return `<div class="kd-g ${lane ? 'lane' : ''}" data-edges="${esc(JSON.stringify(g.edges))}" style="grid-template-columns:repeat(${cols},minmax(min-content,1fr))">${boxes}</div>`;
}

let kdSeq = 0;
/* draw the arrows of every diagram under root (call when it is visible; again on resize) */
function kdDraw(root) {
  root?.querySelectorAll('.kd-g').forEach(box => {
    box.querySelectorAll(':scope > .kd-svg, :scope > .kd-l').forEach(x => x.remove());
    const edges = JSON.parse(box.dataset.edges || '[]');
    const B = box.getBoundingClientRect();
    if (!B.width) return;
    const R = [...box.querySelectorAll(':scope > .kd-n')].map(n => {
      const r = n.getBoundingClientRect();
      return { l: r.left - B.left, t: r.top - B.top, r: r.right - B.left, b: r.bottom - B.top, cx: (r.left + r.right) / 2 - B.left, cy: (r.top + r.bottom) / 2 - B.top };
    });
    const row = i => +box.children[i].style.gridRow, col = i => +box.children[i].style.gridColumn;
    // 1. the side of each end: [side of from, side of to]
    const plan = edges.map(([a, z, , route]) => {
      const A = R[a], Z = R[z];
      if (route === 'below') return ['b', 'b'];
      if (route === 'w') return ['r', 'r'];
      if (route === 'wt') return ['t', 'l'];
      if (route === 'wb') return ['r', 'b'];
      if (row(a) === row(z)) return Z.cx > A.cx ? ['r', 'l'] : ['l', 'r'];
      if (col(a) === col(z)) return Z.cy > A.cy ? ['b', 't'] : ['t', 'b'];
      if (route === 'v') return [Z.cy > A.cy ? 'b' : 't', Z.cx > A.cx ? 'l' : 'r'];
      return [Z.cx > A.cx ? 'r' : 'l', Z.cy > A.cy ? 't' : 'b'];
    });
    // 2. spread the ends that share a side of a box (sorted by where the other end is, so arrows don't cross)
    const slots = new Map();
    plan.forEach(([s0, s1], e) => {
      [[edges[e][0], s0, edges[e][1]], [edges[e][1], s1, edges[e][0]]].forEach(([n, side, other], end) => {
        const key = n + side; (slots.get(key) || slots.set(key, []).get(key)).push({ e, end, other });
      });
    });
    const pos = new Map();
    slots.forEach((list, key) => {
      const side = key.slice(-1), horiz = side === 't' || side === 'b';
      const n = +key.slice(0, -1);
      // by where the other end is; several in one column / row: the farther one goes outermost, so the elbows
      // nest instead of crossing (to the right: farther = more left; to the left: farther = more right)
      const k = (p) => (horiz ? [R[p.other].cx, (R[p.other].cx > R[n].cx ? -1 : 1) * R[p.other].cy]
                              : [R[p.other].cy, (R[p.other].cy > R[n].cy ? -1 : 1) * R[p.other].cx]);
      list.sort((p, q) => { const a = k(p), b = k(q); return Math.abs(a[0] - b[0]) > 1 ? a[0] - b[0] : a[1] - b[1]; });
      // a 'wb'/'w' arrow sharing a side with others leaves from the middle of that side, so it runs on the same line
      const shared = list.length > 1 && list.some(p => edges[p.e][3] === 'wb' || edges[p.e][3] === 'w');
      list.forEach((p, k) => pos.set(p.e + ':' + p.end, shared ? 0.5 : (k + 1) / (list.length + 1)));
    });
    const at = (n, side, f) => {
      const r = R[n];
      return side === 'l' ? [r.l, r.t + (r.b - r.t) * f] : side === 'r' ? [r.r, r.t + (r.b - r.t) * f]
        : side === 't' ? [r.l + (r.r - r.l) * f, r.t] : [r.l + (r.r - r.l) * f, r.b];
    };
    const laneY = Math.max(...R.map(r => r.b)) + 22;
    const id = 'kd-arrow-' + (++kdSeq);
    let svg = `<svg class="kd-svg" width="${B.width}" height="${box.scrollHeight}" aria-hidden="true"><defs>
      <marker id="${id}" viewBox="0 0 10 10" refX="9" refY="5" markerWidth="7" markerHeight="7" orient="auto-start-reverse"><path d="M0 0L10 5L0 10z" fill="currentColor"/></marker></defs>`;
    const labels = [];
    // a waypoint [col, row] is a box centre (integer) or a gutter between two columns / rows (x.5)
    const colX = c => { const k = Math.floor(c); const cs = R.filter((_, i) => col(i) === k + 1);
      if (c === k) return cs.reduce((s, r) => s + r.cx, 0) / cs.length;
      const L = Math.max(...cs.map(r => r.r)), Rr = Math.min(...R.filter((_, i) => col(i) === k + 2).map(r => r.l)); return (L + Rr) / 2; };
    const rowY = w => { const k = Math.floor(w); const rs = R.filter((_, i) => row(i) === k + 1);
      if (w === k) return rs.reduce((s, r) => s + r.cy, 0) / rs.length;
      const B2 = Math.max(...rs.map(r => r.b)), below = R.filter((_, i) => row(i) === k + 2); if (!below.length) return B2 + 24;
      return (B2 + Math.min(...below.map(r => r.t))) / 2; };
    edges.forEach(([a, z, label, route, style, wps], e) => {
      const [s0, s1] = plan[e];
      let p0 = at(a, s0, pos.get(e + ':0')), p1 = at(z, s1, pos.get(e + ':1'));
      let pts;
      if (route === 'below') pts = [p0, [p0[0], laneY], [p1[0], laneY], p1];
      else if (route === 'w' || route === 'wt' || route === 'wb') { pts = [p0]; let cur = p0;
        for (const [wc, wr] of wps || []) { const w = [colX(wc), rowY(wr)];
          if (cur[0] !== w[0] && cur[1] !== w[1]) pts.push([w[0], cur[1]]);
          pts.push(w); cur = w; }
        if (cur[0] !== p1[0] && cur[1] !== p1[1]) pts.push([p1[0], cur[1]]);
        pts.push(p1); }
      else if (row(a) === row(z)) { const y = (p0[1] + p1[1]) / 2; p0 = [p0[0], y]; p1 = [p1[0], y]; pts = [p0, p1]; }
      else if (col(a) === col(z)) { const x = (p0[0] + p1[0]) / 2; p0 = [x, p0[1]]; p1 = [x, p1[1]]; pts = [p0, p1]; }
      else if (s0 === 'l' || s0 === 'r') pts = [p0, [p1[0], p0[1]], p1];
      else pts = [p0, [p0[0], p1[1]], p1];
      svg += `<polyline class="kd-e ${style === 'no' ? 'no' : ''}" points="${pts.map(p => p.map(v => v.toFixed(1)).join(',')).join(' ')}" marker-end="url(#${id})"/>`;
      if (!label) return;
      // the label sits on the longest horizontal segment (each runs along its own row, so labels of arrows leaving
      // one box don't pile up on parallel vertical runs); an arrow with no horizontal part: its longest segment
      let best = -1, bl = -1;
      for (let i = 0; i < pts.length - 1; i++) {
        const horiz = Math.abs(pts[i + 1][1] - pts[i][1]) < 1, l = Math.abs(pts[i + 1][0] - pts[i][0]);
        if (horiz && l > 40 && l > bl) { bl = l; best = i; }
      }
      if (best < 0) for (let i = 0; i < pts.length - 1; i++) { const l = Math.hypot(pts[i + 1][0] - pts[i][0], pts[i + 1][1] - pts[i][1]); if (l > bl) { bl = l; best = i; } }
      const mx = (pts[best][0] + pts[best + 1][0]) / 2, my = (pts[best][1] + pts[best + 1][1]) / 2;
      labels.push(`<span class="kd-l ${style === 'no' ? 'no' : ''}" style="left:${mx.toFixed(1)}px;top:${my.toFixed(1)}px">${esc(label)}</span>`);
    });
    box.insertAdjacentHTML('beforeend', svg + '</svg>' + labels.join(''));
  });
}
addEventListener('resize', () => kdDraw(document));
