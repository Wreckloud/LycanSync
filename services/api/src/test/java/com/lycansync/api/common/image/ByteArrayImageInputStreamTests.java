package com.lycansync.api.common.image;

import org.junit.jupiter.api.Test;

import java.io.IOException;

import static org.assertj.core.api.Assertions.assertThat;
import static org.assertj.core.api.Assertions.assertThatThrownBy;

/**
 * 图片解码器探测格式、回退重读以及读取尾部时的流边界。
 *
 * @author Wreckloud
 * @since 2026-12-15
 */
class ByteArrayImageInputStreamTests {
    @Test
    void shouldSupportSeekingAndPartialReadsWithoutCaching() throws IOException {
        try (var input = new ByteArrayImageInputStream(new byte[]{-1, 2, 3})) {
            assertThat(input.isCached()).isFalse();
            assertThat(input.read()).isEqualTo(255);
            input.mark();
            assertThat(input.readBit()).isZero();
            byte[] result = new byte[4];
            assertThat(input.read(result, 1, 3)).isEqualTo(2);
            assertThat(input.getBitOffset()).isZero();
            assertThat(result).containsExactly(0, 2, 3, 0);
            assertThat(input.read()).isEqualTo(-1);
            input.reset();
            assertThat(input.readUnsignedShort()).isEqualTo(0x0203);
            input.seek(Long.MAX_VALUE);
            assertThat(input.read(result)).isEqualTo(-1);
            assertThat(input.read(result, 0, 0)).isZero();
            assertThatThrownBy(() -> input.read(result, 1, 4)).isInstanceOf(IndexOutOfBoundsException.class);
        }
    }

    @Test
    void shouldRejectReadsAfterClose() throws IOException {
        var input = new ByteArrayImageInputStream(new byte[0]);
        input.close();
        assertThatThrownBy(input::read).isInstanceOf(IOException.class);
        assertThatThrownBy(() -> input.read(new byte[1])).isInstanceOf(IOException.class);
    }
}
