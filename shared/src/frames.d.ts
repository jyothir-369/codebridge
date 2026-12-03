import { ErrorCode } from './errors.js';
export interface ProjectInfo {
    id: string;
    name: string;
}
export interface HelloFrame {
    type: 'hello';
    v: number;
    device: string;
    extVersion: string;
    projects: ProjectInfo[];
}
export interface WelcomeFrame {
    type: 'welcome';
    v: number;
    session: string;
    heartbeatMs: number;
}
export interface CallFrame {
    type: 'call';
    v: number;
    id: string;
    tool: string;
    args: Record<string, unknown>;
    deadlineMs: number;
}
export interface ResultFrame {
    type: 'result';
    v: number;
    id: string;
    ok: true;
    data: unknown;
}
export interface ChunkFrame {
    type: 'chunk';
    v: number;
    id: string;
    seq: number;
    total: number;
    data: string;
}
export interface ErrorFrame {
    type: 'error';
    v: number;
    id: string;
    code: ErrorCode;
    message: string;
}
export interface CancelFrame {
    type: 'cancel';
    v: number;
    id: string;
}
export interface PingFrame {
    type: 'ping';
    v: number;
    t: number;
}
export interface PongFrame {
    type: 'pong';
    v: number;
    t: number;
}
export interface ByeFrame {
    type: 'bye';
    v: number;
    reason: string;
}
export type Frame = HelloFrame | WelcomeFrame | CallFrame | ResultFrame | ChunkFrame | ErrorFrame | CancelFrame | PingFrame | PongFrame | ByeFrame;
export declare function encodeFrame(frame: Frame): string;
export declare function decodeFrame(raw: string | Buffer): {
    ok: true;
    frame: Frame;
} | {
    ok: false;
    code: ErrorCode;
    message: string;
};
