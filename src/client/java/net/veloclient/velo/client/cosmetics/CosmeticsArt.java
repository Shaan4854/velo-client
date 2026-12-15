package net.veloclient.velo.client.cosmetics;

import java.util.Map;
import java.util.Optional;
import java.util.concurrent.ConcurrentHashMap;

/**
 * Asks for the full art of a cosmetic that is actually being worn or opened.
 *
 * <p>Since 652548e4 the catalog only prefetches the small store art (card, preview, sheet, thumb) and leaves the real
 * files - wing meshes, pet models and sheets, emote files - to be fetched "when an item is worn, opened or equipped".
 * Nothing on the render path ever asked for them, so a worn item whose art is remote could never build: wings, pets
 * and emotes stayed invisible while the bundled hat and the code-drawn aura kept working.
 *
 * <p>{@link #ensure} is that ask. It is safe to call every frame: each item id is asked at most once per
 * {@link #AGAIN_MILLIS}, and {@link CosmeticsCatalog#file(String)} itself stops asking while a download is in flight.
 */
public final class CosmeticsArt {

	/** Ask again this often while an item stays worn and its art has not arrived. */
	private static final long AGAIN_MILLIS = 20_000L;

	/** Item id -> when it was last asked. */
	private static final Map<String, Long> ASKED = new ConcurrentHashMap<>();

	private CosmeticsArt() {
	}

	/**
	 * Requests the files of the worn item {@code id} in the given category, e.g. {@code ensure("wings_", "phoenix")}.
	 * The catalog names items by category prefix ({@code wings_phoenix}, {@code pet_ember}, {@code emote_wave}); a
	 * caller that already holds the catalog id can pass an empty prefix.
	 */
	public static void ensure(String categoryPrefix, String id) {
		if (id == null || id.isEmpty()) {
			return;
		}
		String key = (categoryPrefix == null ? "" : categoryPrefix) + id;
		long now = System.currentTimeMillis();
		Long last = ASKED.get(key);
		if (last != null && now - last < AGAIN_MILLIS) {
			return;
		}
		ASKED.put(key, now);
		try {
			Optional<CosmeticsCatalog.Item> item = CosmeticsCatalog.item(key);
			if (item.isEmpty() && categoryPrefix != null && !categoryPrefix.isEmpty()) {
				item = CosmeticsCatalog.item(id);
			}
			item.ifPresent(found -> {
				Map<String, String> files = found.files();
				if (files == null || files.isEmpty()) {
					return;
				}
				for (String sha : files.values()) {
					if (sha != null && !sha.isEmpty()) {
						// the call that starts the download; null comes back until the file has landed
						CosmeticsCatalog.file(sha);
					}
				}
			});
		} catch (Throwable ignored) {
			// never let a cosmetic's art break a frame
		}
	}
}
