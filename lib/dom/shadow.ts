// Shadow trees, including closed ones where Chrome lets extensions see them.

/** Shadow root of an element, or undefined when this browser cannot tell whether a closed one exists. */
export function shadowOf(element: Element): ShadowRoot | null | undefined {
  if (element.shadowRoot) return element.shadowRoot;
  // Chrome accepts only HTML elements here. SVG icons and MathML are still
  // traversed by the scanner, including HTML inside SVG foreignObject.
  if (!(element instanceof HTMLElement)) return null;
  const dom = (globalThis as unknown as { chrome?: { dom?: { openOrClosedShadowRoot?: (e: HTMLElement) => ShadowRoot | null } } })
    .chrome?.dom;
  return dom?.openOrClosedShadowRoot ? dom.openOrClosedShadowRoot(element) : undefined;
}

/** Whether a selector fits an element. A form with a field named "matches" has that field in place of the function. */
export const matches = (element: Element, selector: string): boolean => Element.prototype.matches.call(element, selector);

/** The node around this one, also from a shadow root to the element it belongs to. */
export function parentOf(node: Node): Node | null {
  return node.parentNode ?? (node instanceof ShadowRoot ? node.host : null);
}

/** Every element at a point, looking inside shadow roots. */
export function elementsAt(root: Document | ShadowRoot, x: number, y: number): Element[] {
  // A shadow root also lists the elements around it; its host's tree has those.
  return (root.elementsFromPoint?.(x, y) ?? []).filter((element) => element.getRootNode() === root).flatMap((element) => {
    const shadow = shadowOf(element);
    return shadow ? [element, ...elementsAt(shadow, x, y)] : [element];
  });
}

/** Whether a node is the ancestor, or anywhere inside it, also through shadow roots. */
export function isInside(node: Node, ancestor: Node): boolean {
  for (let at: Node | null = node; at; at = parentOf(at)) {
    if (at === ancestor) return true;
  }
  return false;
}
