import { type AudioContent, checkAudioSize, type Model, oggOpusAttachment, supportsAudioInput } from "@oh-my-pi/pi-ai";
import { t } from "@oh-my-pi/pi-utils/coda-i18n";
import { peekFile } from "@oh-my-pi/pi-utils/peek-file";

// Extensions route unsupported or damaged files to an explicit error, never to
// text decoding. Admission itself requires a complete, checksummed Ogg stream.
export function isAudioPath(path: string): boolean {
	return /\.(?:ogg|oga|opus|wav|wave|mp3|m4a|aac|flac|aiff?|pcm|wma)(?:[?#].*)?$/i.test(path);
}

function hasAudioHeader(bytes: Uint8Array): boolean {
	if (bytes.length < 4) return false;
	const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
	const magic = view.getUint32(0);
	return magic === 0x4f676753 || magic === 0x664c6143 || (magic >>> 8) === 0x494433 ||
		(magic === 0x52494646 && bytes.length >= 12 && view.getUint32(8) === 0x57415645);
}

export async function isAudioFile(path: string): Promise<boolean> {
	return isAudioPath(path) || peekFile(path, 12, hasAudioHeader);
}

export async function readLocalAudio(
	path: string,
	size: number,
	model: Model | undefined,
	previousBytes = 0,
): Promise<AudioContent> {
	if (!supportsAudioInput(model)) throw new Error(t("coda.audio.unsupported"));
	checkAudioSize(previousBytes + 4 * Math.ceil(size / 3), model);
	// A growth race must neither bypass the budget nor upload a partial file.
	const bytes = await Bun.file(path).slice(0, size + 1).bytes();
	if (bytes.length !== size) throw new Error(t("coda.audio.invalid"));
	return oggOpusAttachment(bytes, path);
}
