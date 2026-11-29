package net.veloclient.velo.devbuild;

import net.veloclient.velo.client.addon.VeloAddon;
import net.veloclient.velo.module.ModuleRegistry;

/** Modules promoted from the dev build (loaded by name from VeloPreview). */
public final class DevFeatures implements VeloAddon {

	@Override
	public void onVeloInitialize() {
		ModuleRegistry.register(new ShieldIndicatorModule());
		ModuleRegistry.register(new net.veloclient.velo.devbuild.slots.NumberedInventoryModule());
		ModuleRegistry.register(new net.veloclient.velo.devbuild.colors.ColorCodesModule());
		//? if >=1.21.11 && <26.1 {
		// TEST BUILD (FPS check): Velo Rewind on 1.21.11 is new since 1.5.1 - opt-in (-Dvelo.rewind=true)
		if (Boolean.getBoolean("velo.rewind")) {
			ModuleRegistry.register(new net.veloclient.velo.devbuild.rewind.RewindModule());
		}
		net.veloclient.velo.devbuild.accounts.AccountSwitcher.register();
		//?} else if >=26.2 {
		/*ModuleRegistry.register(new net.veloclient.velo.devbuild.rewind.RewindModule());
		net.veloclient.velo.devbuild.accounts.AccountSwitcher.register();
		*///?}
	}
}
