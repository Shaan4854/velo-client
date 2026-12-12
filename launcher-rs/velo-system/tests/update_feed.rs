//! Step 5 of the fork's native launcher work: the updater's decisions for a release list that comes from this repo,
//! checked without a network, a published release or the 1.6.2.2 reference build (`gate/pipeline` needs that one).
//! The fixture is the shape GitHub's releases API returns, with the asset names `release_assets.py` promises.

use serde_json::json;
use std::path::{Path, PathBuf};
use std::sync::Arc;
use velo_core::env::Env;
use velo_system::server::Offline;
use velo_system::update_service::{Install, Updater};

fn temp(name: &str) -> PathBuf {
    let dir = Path::new(env!("CARGO_TARGET_TMPDIR")).join(format!("velo-feed-test-{}-{name}", std::process::id()));
    let _ = std::fs::remove_dir_all(&dir);
    std::fs::create_dir_all(&dir).unwrap();
    dir
}

fn env(root: &Path, version: &str) -> Arc<Env> {
    let mut env = Env::new(version.into(), false, root.join("resources"), root.join("nojava"));
    env.root = root.to_path_buf();
    env.shared_root = root.to_path_buf();
    Arc::new(env)
}

fn updater(env: &Arc<Env>) -> Updater {
    let exe = env.root.join("velo-launcher");
    std::fs::write(&exe, "").unwrap();
    Updater::new(env.clone(), Some(Install { exe, hop: None }), Arc::new(Offline))
}

fn asset(name: &str, url: &str, id: i64) -> serde_json::Value {
    json!({
        "name": name,
        "browser_download_url": url,
        "size": 1234,
        "updated_at": "2026-12-11T10:00:00Z",
        "id": id,
    })
}

const DOWNLOADS: &str = "https://github.com/Shaan4854/velo-client/releases/download";

/// The releases list this repo would have after publishing 1.6.7-offline-probe the way release_assets.py names things.
fn fixture() -> String {
    let v = "1.6.7-offline-probe";
    let mut assets = vec![
        asset("Velo-Client-Setup-1.6.7-offline-probe.exe", &format!("{DOWNLOADS}/v{v}/Velo-Client-Setup-1.6.7-offline-probe.exe"), 1),
        asset("Velo.Client.Launcher-1.6.7-offline-probe.exe", &format!("{DOWNLOADS}/v{v}/Velo.Client.Launcher-1.6.7-offline-probe.exe"), 2),
        asset("velo-client-launcher-1.6.7-offline-probe_amd64.deb", &format!("{DOWNLOADS}/v{v}/velo-client-launcher-1.6.7-offline-probe_amd64.deb"), 3),
        asset("velo-client-launcher-1.6.7-offline-probe-app-windows-x64.zip", &format!("{DOWNLOADS}/v{v}/velo-client-launcher-1.6.7-offline-probe-app-windows-x64.zip"), 4),
        asset("releases.json", &format!("{DOWNLOADS}/v{v}/releases.json"), 5),
    ];
    // the per-version mod jars the native launcher downloads on Play
    for (i, game) in ["1.8.9", "1.21.11", "26.2", "26.3"].into_iter().enumerate() {
        let name = format!("velo-client-{v}+{game}.jar");
        assets.push(asset(&name, &format!("{DOWNLOADS}/v{v}/{name}"), 10 + i as i64));
    }
    json!([
        { "tag_name": "v1.6.6", "draft": false, "body": "older", "html_url": "https://github.com/Shaan4854/velo-client/releases/tag/v1.6.6",
          "assets": [ asset("Velo-Client-Setup-1.6.6.exe", &format!("{DOWNLOADS}/v1.6.6/Velo-Client-Setup-1.6.6.exe"), 100) ] },
        { "tag_name": "v1.6.9", "draft": true, "body": "not published yet", "html_url": "https://github.com/Shaan4854/velo-client/releases/tag/v1.6.9",
          "assets": [ asset("Velo-Client-Setup-1.6.9.exe", &format!("{DOWNLOADS}/v1.6.9/Velo-Client-Setup-1.6.9.exe"), 200) ] },
        { "tag_name": format!("v{v}"), "draft": false, "body": "the fork's own feed", "html_url": format!("https://github.com/Shaan4854/velo-client/releases/tag/v{v}"),
          "assets": assets },
    ])
    .to_string()
}

#[test]
fn the_updater_reads_this_repos_release_list_and_picks_its_jars() {
    let root = temp("feed");
    let env = env(&root, "1.6.6");
    let u = updater(&env);
    // the launcher bundles these two jars, which is what makes the updater consider a mod update at all
    std::fs::create_dir_all(env.resources.join("gamejars")).unwrap();
    for key in ["1.21.11", "26.2"] {
        std::fs::write(env.resources.join("gamejars").join(format!("{key}.jar")), b"jar").unwrap();
    }

    let release = u.release_from(&fixture()).expect("the fixture list parses");

    // newest published release wins, the draft is ignored
    assert_eq!(release.version, "1.6.7-offline-probe");
    assert_eq!(release.page_url, "https://github.com/Shaan4854/velo-client/releases/tag/v1.6.7-offline-probe");
    assert_eq!(release.notes, "the fork's own feed");
    assert!(release.launcher_newer, "1.6.7-offline-probe is newer than 1.6.6");

    // the mod jars it offers are this repo's, named <release>+<game>.jar, and only for versions the launcher has
    let mut keys: Vec<&str> = release.mod_assets.iter().map(|(k, _)| k.as_str()).collect();
    keys.sort();
    assert_eq!(keys, vec!["1.21.11", "26.2"]);
    for (key, a) in &release.mod_assets {
        assert_eq!(a.name, format!("velo-client-1.6.7-offline-probe+{key}.jar"));
        assert!(a.url.starts_with(DOWNLOADS), "{}", a.url);
        assert!(a.url.contains("/v1.6.7-offline-probe/"), "{}", a.url);
    }
}

#[test]
fn an_installer_comes_from_the_same_release() {
    let root = temp("installer");
    let env = env(&root, "1.6.6");
    let u = updater(&env);
    let release = u.release_from(&fixture()).unwrap();
    // Windows takes an .exe, macOS a .dmg, and Linux a .deb only where dpkg or apt installs one: an OS with no
    // installer path has nothing to assert here.
    match release.installer {
        Some(installer) => {
            assert!(installer.url.contains("/v1.6.7-offline-probe/"), "{}", installer.url);
            assert!(!installer.url.contains("/v1.6.6/"), "{}", installer.url);
        }
        None => eprintln!("no installer for this OS: nothing to check"),
    }
}

#[test]
fn an_empty_list_is_an_error_not_a_silent_no_op() {
    let root = temp("empty");
    let env = env(&root, "1.6.6");
    let u = updater(&env);
    assert!(u.release_from("[]").is_err(), "no releases published yet is an error the caller reports");
}

/// The arrival check against the release that shipped today: v1.6.7-2 carried the 1.6.7 launcher, so its installer
/// installed the version that was already there, exited 0, and the next start reported "Update didn't arrive"
/// (five automatic reports, 2026-12-12). With the launcher packaged as 1.6.7.2 the same comparison accepts it, which is
/// what closes the loop - and the release tag and the packaged launcher version have to move together for that to hold.
#[test]
fn a_release_tag_and_the_packaged_launcher_version_move_together() {
    use std::cmp::Ordering::Less;
    use velo_core::mods::compare_versions as compare;

    // what broke: an install can never catch up with the tag it was told about
    assert_eq!(compare("1.6.7", "1.6.7-2"), Less, "a 1.6.7 launcher can never arrive at a v1.6.7-2 release");
    // the fix: the launcher installed from that release reports 1.6.7.2, which the arrival check counts as arrived
    assert!(compare("1.6.7.2", "1.6.7-2").is_ge(), "the packaged 1.6.7.2 launcher counts as arrived");

    // end to end through the updater: the same release offers a 1.6.7.2 launcher nothing to install
    let root = temp("same-version");
    let env = env(&root, "1.6.7.2");
    let u = updater(&env);
    let list = json!([{
        "tag_name": "v1.6.7-2",
        "draft": false,
        "body": "",
        "html_url": "https://github.com/Shaan4854/velo-client/releases/tag/v1.6.7-2",
        "assets": [ asset("Velo.Client.Launcher-1.6.7.exe", &format!("{DOWNLOADS}/v1.6.7-2/Velo.Client.Launcher-1.6.7.exe"), 1) ],
    }])
    .to_string();
    let release = u.release_from(&list).expect("the release list parses");
    assert!(!release.launcher_newer, "1.6.7.2 is not behind v1.6.7-2");
    assert!(!release.anything(), "so there is nothing to install, and no update loop");
}
