package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;
import net.veloclient.velo.client.cosmetics.CapeManager;
import net.veloclient.velo.client.cosmetics.aura.AuraEffects;
import net.veloclient.velo.client.cosmetics.killfx.KillFxEffects;
import net.veloclient.velo.client.cosmetics.render.KillFxRenderer;
import net.veloclient.velo.dev.pets.PetsModule;

/**
 * Diagnostic harness only: when the game is started with {@code -Dvelo.sweep=1}, this drives each cosmetic
 * renderer through its own preview path a few seconds apart, so a screenshot run can prove the renderer draws
 * even when a config file refuses to equip. It is a dev harness, not an equip: the caption of any frame taken
 * this way has to say so.
 */
public final class SweepPreview {

	private static int ticks;
	private static int step;
	private static boolean on;

	private SweepPreview() {
	}

	public static void register() {
		if (System.getProperty("velo.sweep") == null) {
			return;
		}
		on = true;
		net.fabricmc.fabric.api.client.event.lifecycle.v1.ClientTickEvents.END_CLIENT_TICK.register(client -> tick(client));
	}

	private static void tick(MinecraftClient client) {
		if (!on || client.player == null) {
			return;
		}
		ticks++;
		switch (step) {
			case 0 -> {
				// the cloak library fills in when the client has restored what this account owns, so poll it
				// instead of guessing a delay; give up after ~30 s and say so
				if (ticks >= 40 && ticks % 20 == 0) {
					var library = CapeManager.library();
					String id = library.keySet().stream().findFirst().orElse(null);
					if (id != null) {
						CapeManager.setPreviewOverride(library.get(id));
						VeloClient.LOGGER.warn("Velo sweep preview: cape {} (library id {}, {} bundles)", id, id, library.size());
						step = 1;
						ticks = 0;
					} else if (ticks >= 600) {
						VeloClient.LOGGER.warn("Velo sweep preview: cape - the library stayed empty for 30 s");
						step = 1;
						ticks = 0;
					}
				}
			}
			case 1 -> {
				if (ticks >= 120) {
					PetsModule.preview = "bee";
					VeloClient.LOGGER.warn("Velo sweep preview: pet bee");
					step = 2;
					ticks = 0;
				}
			}
			case 2 -> {
				if (ticks >= 120) {
					KillFxRenderer.spawn(KillFxEffects.Kind.BLACKHOLE, AuraEffects.Settings.DEFAULT,
							client.player.getX(), client.player.getY(), client.player.getZ());
					VeloClient.LOGGER.warn("Velo sweep preview: killfx blackhole at the player");
					step = 3;
					ticks = 0;
				}
			}
			default -> {
			}
		}
	}
}
