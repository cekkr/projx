export function renderPlayer(root: HTMLElement, context: {
  party: {
    preview: boolean;
    readonly snapshot?: unknown;
    readonly stale?: boolean;
    nearby(): Promise<unknown>;
    join(code: string): Promise<unknown>;
    leave(): Promise<unknown>;
    listen?(): Promise<unknown>;
    stopListening?(): Promise<unknown>;
  };
  player: { autoJoin: boolean; declined: Set<string> };
}): () => void;
