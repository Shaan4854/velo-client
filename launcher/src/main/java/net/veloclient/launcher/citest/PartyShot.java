package net.veloclient.launcher.citest;

import java.io.File;
import javafx.animation.PauseTransition;
import javafx.application.Application;
import javafx.application.Platform;
import javafx.embed.swing.SwingFXUtils;
import javafx.scene.Node;
import javafx.scene.Scene;
import javafx.scene.layout.StackPane;
import javafx.stage.Stage;
import javafx.util.Duration;
import net.veloclient.launcher.auth.AccountType;
import net.veloclient.launcher.auth.MinecraftSession;
import net.veloclient.launcher.auth.OfflineAccounts;
import net.veloclient.launcher.social.LauncherSocial;
import net.veloclient.launcher.theme.LauncherTheme;
import net.veloclient.launcher.theme.LauncherThemePresets;
import net.veloclient.launcher.ui.FriendsView;
import net.veloclient.launcher.ui.PartyView;

/** CI-only throwaway: shows Friends and Party for an offline account and saves PNGs. Not for main. */
public final class PartyShot extends Application {
	static final File OUT = new File(System.getProperty("shot.dir", "shots"));

	@Override
	public void start(Stage stage) {
		OUT.mkdirs();
		String name = "CiParty" + (int) (Math.random() * 9000 + 1000);
		MinecraftSession s = new MinecraftSession(null, Long.MAX_VALUE, null, OfflineAccounts.offlineUuid(name), name, AccountType.OFFLINE);
		LauncherSocial.setSession(s);
		StackPane holder = new StackPane();
		Scene scene = new Scene(holder, 1000, 640);
		scene.getStylesheets().add(PartyShot.class.getResource("/net/veloclient/launcher/launcher.css").toExternalForm());
		stage.setScene(scene);
		stage.show();
		FriendsView.Host fh = new FriendsView.Host() {
			public LauncherTheme theme() { return LauncherThemePresets.VELO_DARK; }
			public MinecraftSession session() { return s; }
			public void signIn() { }
			public void joinServer(String a, javafx.scene.control.Button b, javafx.scene.control.ProgressBar p, javafx.scene.control.Label l) { }
			public void badgeChanged() { }
		};
		PartyView.Host ph = () -> null;
		step(0, 0, () -> { }, () -> { });
		PauseTransition wait = new PauseTransition(Duration.seconds(12));
		wait.setOnFinished(e -> {
			System.out.println("SHOT status=" + LauncherSocial.status() + " token=" + (LauncherSocial.sessionToken() != null));
			holder.getChildren().setAll(FriendsView.build(fh));
			later(1.5, () -> {
				snap(scene, "friends.png");
				holder.getChildren().setAll(PartyView.build(ph));
				later(1.5, () -> {
					snap(scene, "party-empty.png");
					LauncherSocial.partyCreate().whenComplete((r, t) -> Platform.runLater(() -> {
						System.out.println("SHOT partyCreate=" + r + " err=" + t);
						later(2.5, () -> {
							snap(scene, "party-created.png");
							LauncherSocial.partyLeave().whenComplete((r2, t2) -> Platform.runLater(() -> {
								LauncherSocial.shutdown();
								Platform.exit();
								System.exit(0);
							}));
						});
					}));
				});
			});
		});
		wait.play();
	}

	private static void step(int a, int b, Runnable x, Runnable y) { }

	private static void later(double sec, Runnable r) {
		PauseTransition p = new PauseTransition(Duration.seconds(sec));
		p.setOnFinished(e -> r.run());
		p.play();
	}

	private static void snap(Scene scene, String file) {
		try {
			javax.imageio.ImageIO.write(SwingFXUtils.fromFXImage(scene.snapshot(null), null), "png", new File(OUT, file));
			System.out.println("SHOT saved " + file);
		} catch (Exception e) {
			e.printStackTrace();
		}
	}

	public static void main(String[] args) {
		launch(args);
	}
}
