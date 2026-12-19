package net.veloclient.launcher.launch;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.ByteArrayInputStream;
import java.io.FilterInputStream;
import java.io.IOException;
import java.nio.file.Files;
import java.nio.file.Path;
import java.nio.file.attribute.FileTime;
import java.util.Arrays;
import java.util.Random;

import static org.junit.jupiter.api.Assertions.assertEquals;
import static org.junit.jupiter.api.Assertions.assertFalse;
import static org.junit.jupiter.api.Assertions.assertTrue;

class GameJarsStreamTest {
	@TempDir Path tmp;

	@Test
	void comparesAcrossShortReadsAndChunkBoundaries() throws IOException {
		byte[] expected = new byte[3 * 65_536 + 11];
		new Random(3).nextBytes(expected);
		Path jar = Files.write(tmp.resolve("client.jar"), expected);
		try (var partialReads = new FilterInputStream(new ByteArrayInputStream(expected)) {
			@Override
			public int read(byte[] b, int off, int len) throws IOException {
				return super.read(b, off, Math.min(len, 819));
			}
		}) {
			assertTrue(GameJars.sameContents(partialReads, jar));
		}
	}

	@Test
	void checksExactBytesEvenWithIdenticalLengthAndMtime() throws IOException {
		byte[] expected = new byte[2 * 65_536 + 9];
		Path jar = Files.write(tmp.resolve("client.jar"), expected);
		FileTime stamp = Files.getLastModifiedTime(jar);
		for (int index : new int[] {0, 65_536, expected.length - 1}) {
			byte[] other = expected.clone();
			other[index] = 1;
			Files.write(jar, other);
			Files.setLastModifiedTime(jar, stamp);
			assertEquals(stamp, Files.getLastModifiedTime(jar));
			assertFalse(GameJars.sameContents(new ByteArrayInputStream(expected), jar));
		}
	}

	@Test
	void differentiatesShorterLongerAndEmptyStreams() throws IOException {
		byte[] exactChunk = new byte[65_536];
		Path jar = Files.write(tmp.resolve("client.jar"), exactChunk);
		assertTrue(GameJars.sameContents(new ByteArrayInputStream(exactChunk), jar));
		assertFalse(GameJars.sameContents(new ByteArrayInputStream(Arrays.copyOf(exactChunk, exactChunk.length - 1)), jar));
		assertFalse(GameJars.sameContents(new ByteArrayInputStream(Arrays.copyOf(exactChunk, exactChunk.length + 1)), jar));
		Files.write(jar, new byte[0]);
		assertTrue(GameJars.sameContents(new ByteArrayInputStream(new byte[0]), jar));
	}
}
