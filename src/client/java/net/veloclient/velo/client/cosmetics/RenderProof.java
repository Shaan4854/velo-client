package net.veloclient.velo.client.cosmetics;

/**
 * TEMPORARY INSTRUMENT (locker proof, Gemini's review 2026-12-15): proves on B's own client that the art for every
 * category A wears actually RESOLVES there - the same accessors the renderers call, on the client thread, with A in the
 * world - and that the file came over the network instead of a cached {@code .preview}. A feed that says A wears a cloak
 * is not proof B can draw one, so this is the missing half.
 *
 * <p>Writes {@code <gameDir>/velo/render-proof.log}, which the proof run copies into the artifact. One line per change,
 * not per frame. Remove with the other instruments.
 */
public final class RenderProof {

	private static final java.util.Map<String, String> LAST = new java.util.concurrent.ConcurrentHashMap<>();
	private static final int MAX_LINES = 3000;
	private static int lines;
	private static int ticks;

	private RenderProof() {
	}

	/** A file the client fetched for the art cache (watermarked = the server's stand-in, not the file itself). */
	public static void fetch(String sha256, boolean watermarked, long bytes, String file) {
		write("FETCH sha=" + sha256 + " watermarked=" + watermarked + " bytes=" + bytes + " file=" + file);
	}

	/** Client thread: what this client can resolve for the other players in its world. Every 20 ticks. */
	public static void tick() {
		//? if >=1.21.11 && <26.1 {
		if (++ticks % 5 != 0) {
			return;
		}
		net.minecraft.client.MinecraftClient client = net.minecraft.client.MinecraftClient.getInstance();
		if (client == null || client.world == null || client.player == null) {
			return;
		}
		for (net.minecraft.client.network.AbstractClientPlayerEntity other : client.world.getPlayers()) {
			if (other != client.player) {
				probe(other);
			}
		}
		//?}
	}

	//? if >=1.21.11 && <26.1 {
	private static void probe(net.minecraft.client.network.AbstractClientPlayerEntity p) {
		//? if >=1.21.11 {
		String who = p.getGameProfile().name();
		java.util.UUID uuid = p.getUuid();

		// ---- cloak: the id the online list carries, then the bundle and the texture the renderer would draw
		String capeId = net.veloclient.velo.client.network.VeloUserRegistry.capeIdFor(uuid, who);
		if (capeId == null) {
			say("cloak", who, "none");
		} else {
			var definition = net.veloclient.velo.client.cosmetics.RemoteCapeCache.resolve(capeId).orElse(null);
			if (definition == null) {
				say("cloak", who, "id=" + capeId + " MISSING art-not-loaded");
			} else {
				var texture = net.veloclient.velo.client.cosmetics.CapeManager.textureIfReady(definition);
				say("cloak", who, "id=" + capeId + (texture == null ? " MISSING texture-not-ready" : " RESOLVED texture=" + texture));
			}
		}

		// ---- wings: model mesh + texture
		var wings = net.veloclient.velo.client.cosmetics.wings.WingsManager.parseNetworkValue(
				net.veloclient.velo.client.network.VeloUserRegistry.wingsIdFor(uuid, who));
		String wingsId = wings == null ? null : wings.id();
		if (wingsId == null) {
			say("wings", who, "none");
		} else {
			var model = net.veloclient.velo.client.cosmetics.wings.WingsManager.model(wingsId);
			var texture = net.veloclient.velo.client.cosmetics.wings.WingsManager.texture(wingsId);
			say("wings", who, "id=" + wingsId + (model == null || texture == null ? " MISSING" : " RESOLVED")
					+ " texture=" + texture + " ["
					+ net.veloclient.velo.client.cosmetics.wings.WingsManager.modelState(wingsId) + "]");
		}

		// ---- aura: the effect kind the particle builder switches on
		var aura = net.veloclient.velo.client.cosmetics.aura.AuraManager.parseNetworkValue(
				net.veloclient.velo.client.network.VeloUserRegistry.auraIdFor(uuid, who));
		if (aura == null) {
			say("aura", who, "none");
		} else {
			var kind = net.veloclient.velo.client.cosmetics.aura.AuraEffects.kind(aura.id());
			say("aura", who, "id=" + aura.id() + (kind == null ? " MISSING kind" : " RESOLVED kind=" + kind));
		}

		// ---- headwear / bodywear: per slot, the mesh and the texture
		String wearValue = net.veloclient.velo.client.network.VeloUserRegistry.wearFor(uuid, who);
		var worn = net.veloclient.velo.client.cosmetics.wear.WearManager.parseNetworkValue(wearValue);
		String head = "none";
		String body = "none";
		for (var item : worn) {
			var type = net.veloclient.velo.client.cosmetics.wear.WearManager.type(item.id()).orElse(null);
			if (type == null) {
				continue;
			}
			var art = net.veloclient.velo.client.cosmetics.wear.WearManager.model(item.id());
			var texture = art == null ? null : net.veloclient.velo.client.cosmetics.wear.WearManager.texture(item.id(), item.color());
			String state = "id=" + item.id() + (art == null ? " MISSING model"
					: texture == null ? " MISSING texture" : " RESOLVED texture=" + texture);
			if (net.veloclient.velo.client.cosmetics.wear.WearManager.headwear(type.slot())) {
				head = state;
			} else {
				body = state;
			}
		}
		say("headwear", who, head);
		say("bodywear", who, body);

		// ---- pet: the model and every texture it needs (PetsModule keeps PetModel's fields in its own package)
		say("pet", who, net.veloclient.velo.dev.pets.PetsModule.artStatus(uuid));

		// ---- shield: the skin id the online list carries for this player, then the loaded art
		String shieldId = net.veloclient.velo.dev.shields.ShieldCosmetics.forPlayer(uuid, who, false);
		if (shieldId == null) {
			say("shield", who, "none");
		} else {
			say("shield", who, "id=" + shieldId
					+ (net.veloclient.velo.dev.shields.ShieldArt.get(shieldId) == null ? " MISSING art" : " RESOLVED art"));
		}

		// ---- name style: what the nametag renderer would style this name with
		String style = net.veloclient.velo.client.network.VeloUserRegistry.nameStyleForName(who);
		if (style == null || style.isEmpty()) {
			say("namestyle", who, "none");
		} else {
			var resolved = net.veloclient.velo.client.namestyle.NameStyles.styleFor(who,
					net.veloclient.velo.client.namestyle.NameStyles.NAME_TAG);
			say("namestyle", who, "id=" + style + (resolved == null ? " MISSING style" : " RESOLVED style"));
		}

		// ---- emote: the live emitter the emote renderer draws from
		var emitter = net.veloclient.velo.client.emotes.EmoteEffects.emitter(uuid);
		say("emote", who, emitter == null ? "none" : "RESOLVED emitter");
		//?}
	}
	//?}

	private static void say(String category, String who, String state) {
		String key = category + "|" + who;
		String before = LAST.put(key, state);
		if (state.equals(before)) {
			return;
		}
		write("RENDER " + category + " who=" + who + " " + state);
	}

	private static void write(String line) {
		if (lines > MAX_LINES) {
			return;
		}
		try {
			java.nio.file.Path dir = net.fabricmc.loader.api.FabricLoader.getInstance().getGameDir().resolve("velo");
			java.nio.file.Files.createDirectories(dir);
			java.nio.file.Files.writeString(dir.resolve("render-proof.log"), line + System.lineSeparator(),
					java.nio.charset.StandardCharsets.UTF_8,
					java.nio.file.StandardOpenOption.CREATE, java.nio.file.StandardOpenOption.APPEND);
			lines++;
		} catch (Throwable ignored) {
			// best effort
		}
	}
}
