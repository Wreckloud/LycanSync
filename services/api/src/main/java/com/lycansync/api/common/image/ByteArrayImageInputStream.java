package com.lycansync.api.common.image;

import javax.imageio.stream.ImageInputStreamImpl;
import java.io.IOException;
import java.util.Objects;

/**
 * 直接在已有图片字节上定位和读取，避免 ImageIO 再建磁盘或内存缓存。
 * 读取期间调用方不能修改原数组。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
public final class ByteArrayImageInputStream extends ImageInputStreamImpl {
    private final byte[] data;

    public ByteArrayImageInputStream(byte[] data) {
        this.data = Objects.requireNonNull(data);
    }

    @Override
    public int read() throws IOException {
        checkClosed();
        bitOffset = 0;
        if (streamPos >= data.length) return -1;
        return Byte.toUnsignedInt(data[(int) streamPos++]);
    }

    @Override
    public int read(byte[] buffer, int offset, int length) throws IOException {
        checkClosed();
        Objects.checkFromIndexSize(offset, length, buffer.length);
        bitOffset = 0;
        if (length == 0) return 0;
        if (streamPos >= data.length) return -1;
        int count = Math.min(length, data.length - (int) streamPos);
        System.arraycopy(data, (int) streamPos, buffer, offset, count);
        streamPos += count;
        return count;
    }
}
