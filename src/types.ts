export type ConnectionState = 'disconnected' | 'connecting' | 'connected' | 'reconnecting';
export type Unsubscribe = () => void;

export interface RGB {
    readonly r: number;
    readonly g: number;
    readonly b: number;
}
