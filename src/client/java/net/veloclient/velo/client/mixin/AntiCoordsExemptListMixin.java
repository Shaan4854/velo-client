package net.veloclient.velo.client.mixin;

import net.veloclient.velo.client.privacy.CoordScrambler;
import org.spongepowered.asm.mixin.Mixin;
import org.spongepowered.asm.mixin.injection.At;
import org.spongepowered.asm.mixin.injection.Inject;
import org.spongepowered.asm.mixin.injection.callback.CallbackInfo;

/**
 * Anti Coords Leak, tab list half: the tab list is drawn while {@link CoordScrambler#exemptDepth} is up, so the lines it
 * hands to the GUI are never scrambled. Same job as {@code AntiCoordsExemptMixin} (which covers the scoreboard sidebar),
 * but as its own mixin because Mixin's refmap builds one entry per mixin member and the two HUD classes map their draw
 * methods to different intermediary names ("Multi-target reference conflict").
 */
//? if <26.1 {
@Mixin(net.minecraft.client.gui.hud.PlayerListHud.class)
public abstract class AntiCoordsExemptListMixin {

	@Inject(method = "render(Lnet/minecraft/client/gui/DrawContext;ILnet/minecraft/scoreboard/Scoreboard;Lnet/minecraft/scoreboard/ScoreboardObjective;)V",
			at = @At("HEAD"), require = 0)
	private void velo$exemptListStart(CallbackInfo ci) {
		CoordScrambler.exemptDepth++;
	}

	@Inject(method = "render(Lnet/minecraft/client/gui/DrawContext;ILnet/minecraft/scoreboard/Scoreboard;Lnet/minecraft/scoreboard/ScoreboardObjective;)V",
			at = @At("RETURN"), require = 0)
	private void velo$exemptListEnd(CallbackInfo ci) {
		CoordScrambler.exemptDepth = Math.max(0, CoordScrambler.exemptDepth - 1);
	}
}
//?} else {
/*// 26.1+: AntiCoordsExemptMixin covers the tab list too (PlayerTabOverlay).
@Mixin(targets = "net.minecraft.client.MinecraftClient")
public abstract class AntiCoordsExemptListMixin {
}
*///?}
