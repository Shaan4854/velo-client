package net.veloclient.velo.client.devtools;

import net.minecraft.client.MinecraftClient;
import net.veloclient.velo.VeloClient;

/**
 * Diagnostic harness only: with {@code -Dvelo.sweep=1} this plays an emote on the local player after a few
 * seconds in the world, through the client's own preview route, so a screenshot run can prove the emote
 * renderer works. A dev harness, not an equip: any frame taken this way has to say so.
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
		String id = System.getProperty("velo.sweep.emote", "air_guitar");
		net.veloclient.velo.client.emotes.Emotes.setPreview(id);
		VeloClient.LOGGER.warn("Velo sweep preview: emote {} (Emotes.setPreview)", id);
	}
}
