const canvas = document.querySelector('svg')!;

window.lycanAnnotationView?.onPaths(paths => {
  canvas.replaceChildren(...paths.map(({ points, color }) => {
    const path = document.createElementNS('http://www.w3.org/2000/svg', 'polyline');
    const vertices = points.length === 1 ? [points[0]!, points[0]!] : points;
    path.setAttribute('points', vertices.map(point => point.join(',')).join(' '));
    path.setAttribute('vector-effect', 'non-scaling-stroke');
    path.setAttribute('fill', 'none');
    path.setAttribute('stroke', color);
    path.setAttribute('stroke-width', '3');
    path.setAttribute('stroke-linecap', 'round');
    path.setAttribute('stroke-linejoin', 'round');
    path.style.filter = 'drop-shadow(0 1px 1px #10151a)';
    return path;
  }));
});
void window.lycanAnnotationView?.ready();
