package net.veloclient.velo.client.mixin;

import org.objectweb.asm.tree.ClassNode;
import org.spongepowered.asm.mixin.extensibility.IMixinConfigPlugin;
import org.spongepowered.asm.mixin.extensibility.IMixinInfo;

import java.util.List;
import java.util.Set;

/**
 * TEST BUILD (FPS check vs 1.5.1): the Velo Rewind mixins on 1.21.11 (new since 1.5.1) are only applied with
 * -Dvelo.rewind=true. Other versions and the other dev-build mixins are untouched.
 */
public final class RewindGatePlugin implements IMixinConfigPlugin {

	private boolean mc1211;

	@Override
	public void onLoad(String mixinPackage) {
		mc1211 = net.fabricmc.loader.api.FabricLoader.getInstance().getModContainer("minecraft")
				.map(m -> m.getMetadata().getVersion().getFriendlyString().equals("1.21.11")).orElse(false);
	}

	@Override
	public boolean shouldApplyMixin(String targetClassName, String mixinClassName) {
		String simpleName = mixinClassName.substring(mixinClassName.lastIndexOf('.') + 1);
		return !(mc1211 && simpleName.startsWith("Rewind") && !Boolean.getBoolean("velo.rewind"));
	}

	@Override
	public String getRefMapperConfig() {
		return null;
	}

	@Override
	public void acceptTargets(Set<String> myTargets, Set<String> otherTargets) {
	}

	@Override
	public List<String> getMixins() {
		return null;
	}

	@Override
	public void preApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {
	}

	@Override
	public void postApply(String targetClassName, ClassNode targetClass, String mixinClassName, IMixinInfo mixinInfo) {
	}
}
