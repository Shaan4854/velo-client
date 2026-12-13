package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;

/**
 * Diagnostic harness only: with {@code -Dvelo.sweep=1} this plays an emote on the local player after a few
 * seconds in the world, through the client's own preview route, so a screenshot run can prove the emote
 * renderer works. With {@code -Dvelo.sweep.cape=1} it also imports a cloak through the client's own importer
 * ({@code CapeManager.importCape}) and equips it with {@code CapeManager.equip}, which is what writes the
 * account file and switches the Cosmetic Cloaks module on, so a run can frame the library cloak renderer.
 * A dev harness driving the client's own API, not a player equipping from the Locker: any frame taken this
 * way has to say so.
 */
public final class SweepPreview {

	private static int ticks;
	private static boolean done;

	private SweepPreview() {
	}

	public static void register() {
		if (System.getProperty("velo.sweep") == null) {
			return;
		}
		net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents.END_CLIENT_TICK.register(SweepPreview::tick);
	}

	private static void tick(MinecraftClient client) {
		if (done || client.player == null) {
			return;
		}
		if (++ticks < 200) { // ~10 s in the world
			return;
		}
		done = true;
		if (System.getProperty("velo.sweep.cape") != null) {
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
				String drawn = net.veloclient.velo.client.cosmetics.CapeManager.renderCape().map(d -> d.id()).orElse("none");
				VeloClient.LOGGER.warn("Velo sweep cape: imported {} equipped {} renderCape {} moduleOn {}", id, id, drawn,
						net.veloclient.velo.client.cosmetics.CapeManager.moduleOn("cape-cosmetics"));
			} catch (Exception e) {
				VeloClient.LOGGER.warn("Velo sweep cape: failed {}", e.toString());
			}
		}
		String id = System.getProperty("velo.sweep.emote", "air_guitar");
		net.veloclient.velo.client.emotes.Emotes.setPreview(id);
		VeloClient.LOGGER.warn("Velo sweep preview: emote {} (Emotes.setPreview)", id);
	}
}
