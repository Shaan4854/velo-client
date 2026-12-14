package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;

/**
 * Diagnostic harness only. With {@code -Dvelo.sweep=1} it plays an emote on the local player after a few seconds
 * in the world, through the client's own preview route, so a screenshot run can prove the emote renderer works.
 *
 * <p>With {@code -Dvelo.sweep.cape=1} it also imports a cloak through the client's own importer
 * ({@code CapeManager.importCape}) and equips it with {@code CapeManager.equip}, which is what writes the account
 * file and switches the Cosmetic Cloaks module on - writing {@code cosmetics-cape.json} by hand leaves the module
 * off, and {@code renderCape()} then draws nothing.
 *
 * <p>Then, as soon as the Store wallet has answered in this client ({@code StoreClient.walletLoaded()}), it equips a
 * cloak that is actually in the local library with a Store item id this account owns, which is the real equip path
 * {@code usable()} gates on the wallet.
 *
 * <p>A dev harness driving the client's own API, not a player equipping from the Locker: any frame taken this way
 * has to say so.
 */
public final class SweepPreview {

	private static int ticks;
	private static boolean libraryDone;
	private static boolean storeDone;
	private static boolean listed;
	private static boolean emoteDone;

	private SweepPreview() {
	}

	public static void register() {
		if (System.getProperty("velo.sweep") == null) {
			return;
		}
		net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents.END_CLIENT_TICK.register(SweepPreview::tick);
	}

	private static void tick(MinecraftClient client) {
		if (client.player == null) {
			return;
		}
		boolean cape = System.getProperty("velo.sweep.cape") != null;
		if (++ticks < 200) { // ~10 s in the world
			return;
		}
		if (ticks % 40 == 0) {
			VeloClient.LOGGER.warn("Velo pos: {} {} {}", (int) Math.floor(client.player.getX()),
					(int) Math.floor(client.player.getY()), (int) Math.floor(client.player.getZ()));
		}
		if (cape && !listed) {
			listed = true;
			StringBuilder all = new StringBuilder();
			net.veloclient.velo.client.cosmetics.CapeManager.allBundles().values().forEach(d -> {
				if (all.length() > 0) {
					all.append(", ");
				}
				all.append(d.id()).append("=").append(d.sourceItemId());
			});
			VeloClient.LOGGER.warn("Velo sweep library: {}", all);
		}
		if (cape && !libraryDone) {
			libraryDone = true;
			try {
				java.awt.image.BufferedImage image = new java.awt.image.BufferedImage(64, 32, java.awt.image.BufferedImage.TYPE_INT_ARGB);
				for (int x = 0; x < 64; x++) {
					for (int y = 0; y < 32; y++) {
						image.setRGB(x, y, (x / 8) % 2 == 0 ? 0xFFFF2860 : 0xFF1EDCFF);
					}
				}
				java.nio.file.Path png = java.nio.file.Files.createTempFile("sweep-cloak", ".png");
				javax.imageio.ImageIO.write(image, "png", png.toFile());
				String id = net.veloclient.velo.client.cosmetics.CapeManager
						.importCape("Sweep Cloak", png, net.veloclient.velo.client.cosmetics.CapePhysicsPreset.defaults()).id();
				net.veloclient.velo.client.cosmetics.CapeManager.equip(id);
				VeloClient.LOGGER.warn("Velo sweep cape: imported {} equipped {} renderCape {} moduleOn {}", id, id,
						drawn(), net.veloclient.velo.client.cosmetics.CapeManager.moduleOn("cape-cosmetics"));
			} catch (Exception e) {
				VeloClient.LOGGER.warn("Velo sweep cape: failed {}", e.toString());
			}
		}
		if (cape && !storeDone && ticks >= 2400 && net.veloclient.velo.client.network.StoreClient.walletLoaded()) {
			storeDone = true;
			try {
				var owned = net.veloclient.velo.client.cosmetics.CapeManager.allBundles().values().stream()
						.filter(d -> d.sourceItemId() != null && !d.sourceItemId().isBlank() && !d.sourceItemId().startsWith("custom:"))
						.filter(d -> net.veloclient.velo.client.network.StoreClient.owns(d.sourceItemId())
								|| net.veloclient.velo.client.network.StoreClient.isOwner())
						.findFirst();
				if (owned.isEmpty()) {
					VeloClient.LOGGER.warn("Velo sweep store cape: wallet loaded but no Store cloak in the library is owned");
				} else {
					String id = owned.get().id();
					net.veloclient.velo.client.cosmetics.CapeManager.equip(id);
					VeloClient.LOGGER.warn("Velo sweep store cape: equipped {} source {} renderCape {}", id,
							owned.get().sourceItemId(), drawn());
				}
			} catch (Exception e) {
				VeloClient.LOGGER.warn("Velo sweep store cape: failed {}", e.toString());
			}
		}
		if (!emoteDone) {
			emoteDone = true;
			String id = System.getProperty("velo.sweep.emote", "air_guitar");
			net.veloclient.velo.client.emotes.Emotes.setPreview(id);
			VeloClient.LOGGER.warn("Velo sweep preview: emote {} (Emotes.setPreview)", id);
		}
	}

	private static String drawn() {
		return net.veloclient.velo.client.cosmetics.CapeManager.renderCape().map(d -> d.id()).orElse("none");
	}
}
