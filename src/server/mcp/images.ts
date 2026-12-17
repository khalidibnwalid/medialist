import $handleFileUpload from "@/server/utils/file/handleFileUpload";
import { ThumbnailOptions } from "@/utils/lib/fileHandling/thumbnailOptions";
import { lookup } from "dns/promises";
import { readFile } from "fs/promises";
import { isIP } from "net";
import { join } from "path";
import sharp from "sharp";
import { Readable } from "stream";
import { ToolError } from "./protocol";

const MAX_IMAGE_BYTES = 1024 * 1024 * 25; // 25MB
const DOWNLOAD_TIMEOUT = 1000 * 20;
const MAX_REDIRECTS = 5;
/** longest side of the images returned to the model */
const VIEW_MAX_SIZE = 1024;

const FORMAT_EXTENSIONS: Record<string, string> = {
    jpeg: 'jpg', png: 'png', webp: 'webp', gif: 'gif', svg: 'svg', tiff: 'tiff', avif: 'avif', heif: 'heic',
}

/** the server fetches URLs given by the model: don't let it reach the server's own network (cloud metadata, routers, ...)
 * unless the owner opts in (e.g. images hosted on the LAN) */
const allowPrivateUrls = () => process.env.MCP_ALLOW_PRIVATE_URLS === 'true'

export function isPrivateAddress(ip: string) {
    if (isIP(ip) === 4) {
        const [a, b] = ip.split('.').map(Number)
        return a === 0 || a === 10 || a === 127
            || (a === 100 && b >= 64 && b <= 127) // CGNAT
            || (a === 169 && b === 254) // link-local, cloud metadata
            || (a === 172 && b >= 16 && b <= 31)
            || (a === 192 && b === 168)
            || (a === 192 && b === 0)
            || (a === 198 && (b === 18 || b === 19))
            || a >= 224 // multicast & reserved
    }
    const v6 = ip.toLowerCase().replace(/^\[|\]$/g, '')
    if (v6 === '::' || v6 === '::1') return true
    const mapped = v6.match(/^::ffff:(\d+\.\d+\.\d+\.\d+)$/)
    if (mapped) return isPrivateAddress(mapped[1])
    return /^(fc|fd|fe8|fe9|fea|feb|ff)/.test(v6)
}

async function assertPublicUrl(url: URL) {
    if (url.protocol !== 'http:' && url.protocol !== 'https:')
        throw new ToolError('Image URL must be http or https')
    if (allowPrivateUrls()) return

    const hostname = url.hostname.replace(/^\[|\]$/g, '')
    const addresses = isIP(hostname)
        ? [hostname]
        : (await lookup(hostname, { all: true }).catch(() => {
            throw new ToolError(`Could not resolve ${hostname}`)
        })).map(a => a.address)
    if (addresses.some(isPrivateAddress))
        throw new ToolError('Image URL points to a private network address (set MCP_ALLOW_PRIVATE_URLS=true to allow it)')
}

/** downloads an image (redirects are followed manually so each hop is checked), verifies it decodes */
export async function $downloadImage(rawUrl: string) {
    let url: URL
    try { url = new URL(rawUrl) } catch { throw new ToolError('Invalid image URL') }

    const signal = AbortSignal.timeout(DOWNLOAD_TIMEOUT)
    let res: Response | null = null
    for (let hop = 0; hop <= MAX_REDIRECTS; hop++) {
        await assertPublicUrl(url)
        res = await fetch(url, {
            redirect: 'manual',
            signal,
            headers: { 'User-Agent': 'MediaList', 'Accept': 'image/*' },
        }).catch((e: Error) => {
            throw new ToolError(`Failed to download the image: ${e.name === 'TimeoutError' ? 'timed out' : e.message}`)
        })
        const location = res.headers.get('location')
        if (res.status >= 300 && res.status < 400 && location) {
            url = new URL(location, url)
            continue
        }
        break
    }
    if (!res || (res.status >= 300 && res.status < 400)) throw new ToolError('Too many redirects')
    if (!res.ok) throw new ToolError(`Failed to download the image: HTTP ${res.status}`)

    const declaredLength = Number(res.headers.get('content-length'))
    if (declaredLength > MAX_IMAGE_BYTES) throw new ToolError('Image is larger than 25MB')

    // read with a cap, content-length can be missing or wrong
    const chunks: Uint8Array[] = []
    let size = 0
    const reader = res.body?.getReader()
    if (!reader) throw new ToolError('Empty response')
    while (true) {
        const { done, value } = await reader.read()
        if (done) break
        size += value.byteLength
        if (size > MAX_IMAGE_BYTES) {
            await reader.cancel()
            throw new ToolError('Image is larger than 25MB')
        }
        chunks.push(value)
    }
    const buffer = Buffer.concat(chunks)

    const metadata = await sharp(buffer).metadata().catch(() => null)
    const extension = metadata?.format && FORMAT_EXTENSIONS[metadata.format]
    if (!extension) throw new ToolError('The URL is not a supported image (jpeg, png, webp, gif, svg, tiff, avif, heic)')

    return { buffer, extension, mimeType: metadata.format === 'svg' ? 'image/svg+xml' : `image/${metadata.format}` }
}

/** downloads an image into `dir` and generates its thumbnails, like an upload from the web app
 * @returns the stored file name */
export async function $saveImageFromUrl(url: string, dir: string, thumbnails: ThumbnailOptions[]) {
    const { buffer, extension, mimeType } = await $downloadImage(url)
    const [fileName, promises] = $handleFileUpload(Readable.from(buffer), dir, {
        fileName: `image.${extension}`,
        thumbnails,
        mimeType,
    })
    await Promise.all(promises)
    return fileName
}

/** an MCP image content of a stored image, downscaled for the model */
export async function $imageContent(dir: string, fileName: string) {
    const buffer = await readFile(join(dir, fileName)).catch(() => {
        throw new ToolError('The image file is missing on the server')
    })
    const data = await sharp(buffer, { animated: false })
        .resize(VIEW_MAX_SIZE, VIEW_MAX_SIZE, { fit: 'inside', withoutEnlargement: true })
        .webp({ quality: 80 })
        .toBuffer()
    return { type: 'image' as const, data: data.toString('base64'), mimeType: 'image/webp' }
}
