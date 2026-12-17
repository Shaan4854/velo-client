package net.veloclient.velo.client.cosmetics;

/**
 * The Locker in the launcher and the Locker in the game write the same files, but they name an item differently: the
 * launcher's list is the Store catalog, so it writes the item id ("wear_top_hat", "aura_orbit", "shield_lionheart"),
 * while the game works in the bare id its own Locker writes ("top_hat", "orbit", "lionheart"). Reading the launcher's
 * value straight into a manager therefore matched nothing - the item resolved to no catalog entry, "do you own it"
 * asked the wallet about "wear_wear_top_hat" and answered no, and the heartbeat sent null for a look the player had
 * just equipped (run 49590715638: GATES wear built=null with two slots in the file, GATES emote networkValue=null with
 * wave on the wheel).
 *
 * <p>Stripping the prefix on the way in is the whole fix: both spellings now name the same item, and a Locker equip made
 * in either place reaches the other side. Capes are the exception - a Store cape's bundle carries a random id with the
 * item in {@code sourceItemId}, so {@link CapeManager} resolves those itself.
 */
public final class CosmeticsIds {

	/** Every Store item prefix the Locker categories use, longest first so "cape_" is tried before "ca". */
	private static final String[] PREFIXES = {"wings_", "shield_", "emote_", "cape_", "aura_", "wear_", "pet_"};

	private CosmeticsIds() {
	}

	/** {@code id} without its Store item prefix ("wear_top_hat" -> "top_hat"); anything else unchanged. */
	public static String bare(String id) {
		if (id == null) {
			return null;
		}
		for (String prefix : PREFIXES) {
			if (id.length() > prefix.length() && id.startsWith(prefix)) {
				return id.substring(prefix.length());
			}
		}
		return id;
	}
}
