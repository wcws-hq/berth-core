import { StringDecoder } from "node:string_decoder";

export type DemuxedFrame = { channel: "stdout" | "stderr"; data: Buffer };

const HEADER_BYTES = 8;

/**
 * Parses Docker's multiplexed stream format (8 byte header: stream type, 3 zero bytes,
 * big-endian payload length) from arbitrarily split chunks. stdin frames (type 0) are
 * reported as stdout, matching `docker logs` for containers started without a TTY.
 */
export class FrameDemuxer {
	private pending: Buffer = Buffer.alloc(0);

	push(chunk: Buffer): DemuxedFrame[] {
		this.pending = this.pending.length === 0 ? chunk : Buffer.concat([this.pending, chunk]);
		const frames: DemuxedFrame[] = [];
		while (this.pending.length >= HEADER_BYTES) {
			const type = this.pending.readUInt8(0);
			const length = this.pending.readUInt32BE(4);
			if (this.pending.length < HEADER_BYTES + length) break;
			const data = this.pending.subarray(HEADER_BYTES, HEADER_BYTES + length);
			frames.push({ channel: type === 2 ? "stderr" : "stdout", data });
			this.pending = this.pending.subarray(HEADER_BYTES + length);
		}
		return frames;
	}
}

/** Decodes frame payloads to text without splitting multi-byte characters across frames. */
export class ChannelDecoder {
	private readonly decoders = {
		stdout: new StringDecoder("utf8"),
		stderr: new StringDecoder("utf8"),
	};

	decode(frame: DemuxedFrame): string {
		return this.decoders[frame.channel].write(frame.data);
	}
}

const LEADING_TIMESTAMP = /^\d{4}-\d{2}-\d{2}T[\d:.]+(?:Z|[+-]\d{2}:\d{2}) /;

/**
 * Prefixes every line with `[label] ` while tracking line starts across chunks. With `afterTimestamp` the engine's
 * own timestamp stays first on the line and the label follows it, so a reader can still take the time off the front.
 */
export class LinePrefixer {
	private atLineStart = { stdout: true, stderr: true };

	constructor(
		private readonly label: string,
		private readonly afterTimestamp = false,
	) {}

	apply(channel: "stdout" | "stderr", text: string): string {
		let out = "";
		for (const part of text.split(/(?<=\n)/)) {
			if (this.atLineStart[channel]) {
				const stamp = this.afterTimestamp ? (LEADING_TIMESTAMP.exec(part)?.[0] ?? "") : "";
				out += `${stamp}[${this.label}] ${part.slice(stamp.length)}`;
			} else {
				out += part;
			}
			this.atLineStart[channel] = part.endsWith("\n");
		}
		return out;
	}
}
