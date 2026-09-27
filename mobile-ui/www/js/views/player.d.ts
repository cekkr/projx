export function renderPlayer(root: HTMLElement, context: {
  party: { preview: boolean; readonly snapshot?: unknown; nearby(): Promise<unknown>; join(code: string): Promise<unknown>; leave(): Promise<unknown> };
  player: { autoJoin: boolean; declined: Set<string> };
}): () => void;
