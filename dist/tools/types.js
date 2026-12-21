// Keep the start and the end of long output: errors usually sit at the end.
export function truncate(s, max = 8000) {
    if (s.length <= max)
        return s;
    const head = Math.floor(max * 0.3);
    return `${s.slice(0, head)}\n... [${s.length - max} chars cut] ...\n${s.slice(s.length - (max - head))}`;
}
