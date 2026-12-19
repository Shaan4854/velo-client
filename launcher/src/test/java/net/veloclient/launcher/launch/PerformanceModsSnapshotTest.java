package net.veloclient.launcher.launch;

import org.junit.jupiter.api.Test;
import org.junit.jupiter.api.io.TempDir;

import java.io.IOException;
import java.nio.charset.StandardCharsets;
import java.nio.file.Files;
import java.nio.file.Path;
import java.util.Set;
import java.util.zip.ZipEntry;
import java.util.zip.ZipOutputStream;

import static org.junit.jupiter.api.Assertions.assertEquals;

class PerformanceModsSnapshotTest {
	@TempDir Path mods;

	@Test
	void keepsDisabledIdsOutOfEnabledViewAndRefreshesOnRename() throws IOException {
		jar("a.jar", "{\"id\":\"active\",\"provides\":[\"shared\"]}");
		jar("b.jar.disabled", "{\"id\":\"inactive\",\"provides\":[\"shared\",\"only-disabled\"]}");
		jar("missing.jar", null);
		jar("bad-json.jar", "{broken");
		Files.writeString(mods.resolve("not-zip.jar"), "unreadable archive");
		Files.writeString(mods.resolve("skip.txt"), "not selected");
		var first = PerformanceModsInstaller.modIdSnapshot(mods);
		assertEquals(Set.of("active", "inactive", "shared", "only-disabled"), first.installed());
		assertEquals(Set.of("active", "shared"), first.enabled());

		Files.move(mods.resolve("b.jar.disabled"), mods.resolve("b.jar"));
		Files.delete(mods.resolve("a.jar"));
		var next = PerformanceModsInstaller.modIdSnapshot(mods);
		assertEquals(Set.of("inactive", "shared", "only-disabled"), next.installed());
		assertEquals(next.installed(), next.enabled());
	}

	private void jar(String file, String json) throws IOException {
		try (var zip = new ZipOutputStream(Files.newOutputStream(mods.resolve(file)))) {
			zip.putNextEntry(new ZipEntry(json == null ? "info.txt" : "fabric.mod.json"));
			zip.write((json == null ? "readme" : json).getBytes(StandardCharsets.UTF_8));
			zip.closeEntry();
		}
	}
}
