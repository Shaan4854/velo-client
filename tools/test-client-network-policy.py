#!/usr/bin/env python3
"""Compile isolated network policy and cosmetic cache checks with JDK 21 JShell."""
import re
import subprocess
from pathlib import Path
from tempfile import TemporaryDirectory

checkout = Path(__file__).resolve().parents[1]
client = checkout / "src/client/java/net/veloclient/velo/client/network"
launcher = checkout / "launcher/src/main/java/net/veloclient/launcher/social/LauncherSocial.java"
registry = (client / "VeloUserRegistry.java").read_text().split("\n", 1)[1].replace(
    "net.veloclient.velo.client.cosmetics.CosmeticHide", "CosmeticHide"
)


def delay_method(path, name):
    match = re.search(r"static long socialPollDelay\([^\n]+\n.*?\n\t}", path.read_text(), re.S)
    if not match:
        raise AssertionError(f"Poll-delay policy not found in {path.name}")
    return match.group(0).replace("socialPollDelay", name)


checks = """
import java.util.*;
class CosmeticHide {
    static UUID blocked;
    static boolean hidden(UUID id, String part) { return id != null && id.equals(blocked); }
}
""" + registry + "\n" + delay_method(client / "SocialClient.java", "gameDelay") + "\n" + delay_method(launcher, "launcherDelay") + """
void eq(Object actual, Object expected) {
    if (!Objects.equals(actual, expected)) throw new AssertionError("actual=" + actual + ", expected=" + expected);
}
void testSocial() {
    for (boolean game : new boolean[]{true, false}) {
        java.util.function.LongBinaryOperator regular = game ? (h, e) -> gameDelay(h, e, false) : (h, e) -> launcherDelay(h, e, false);
        java.util.function.LongUnaryOperator reset = game ? h -> gameDelay(h, 0, true) : h -> launcherDelay(h, 0, true);
        eq(regular.applyAsLong(0, 50), 29950L);
        eq(regular.applyAsLong(0, 40000), 0L);
        eq(regular.applyAsLong(8000, 1000), 7000L);
        eq(regular.applyAsLong(1, 0), 2000L);
        eq(regular.applyAsLong(990000, 0), 60000L);
        eq(reset.applyAsLong(0), 30000L);
        eq(reset.applyAsLong(1), 8000L);
        eq(reset.applyAsLong(8000), 8000L);
    }
}
String key(UUID id) { return id.toString().replace("-", ""); }
void testCosmetic() {
    UUID online = UUID.randomUUID(), alternate = UUID.randomUUID(), onlyOffline = UUID.randomUUID();
    var full = new VeloUserRegistry.Entry("Wearer", "cloak", "wings", null, false, null, null, false, "lionheart");
    var empty = new VeloUserRegistry.Entry("Wearer", null);
    VeloUserRegistry.replaceAll(Map.of(key(online), full));
    eq(VeloUserRegistry.shieldIdFor(online, "no"), "lionheart");
    eq(VeloUserRegistry.shieldIdFor(alternate, "weAREr"), "lionheart");
    eq(VeloUserRegistry.capeIdFor(alternate, "weAREr"), "cloak");
    eq(VeloUserRegistry.wingsIdFor(alternate, "weAREr"), "wings");
    eq(VeloUserRegistry.takeWanted(100).size(), 0);
    VeloUserRegistry.putOffline(List.of(key(alternate)), Map.of(key(alternate), full));
    VeloUserRegistry.replaceAll(Map.of(key(online), empty));
    eq(VeloUserRegistry.shieldIdFor(alternate, "Wearer"), null);
    eq(VeloUserRegistry.capeIdFor(alternate, "Wearer"), null);
    VeloUserRegistry.putOffline(List.of(key(onlyOffline)), Map.of(key(onlyOffline), full));
    eq(VeloUserRegistry.shieldIdFor(onlyOffline, "Other"), "lionheart");
    eq(VeloUserRegistry.takeWanted(100), List.of(key(onlyOffline)));
    CosmeticHide.blocked = onlyOffline;
    eq(VeloUserRegistry.shieldIdFor(onlyOffline, "Other"), null);
}
{ testSocial(); testCosmetic(); System.out.println("PASS: network policy and cosmetic lookup"); }
/exit
"""

with TemporaryDirectory(prefix="velo-jshell-") as temp:
    result = subprocess.run(
        ["java", "-XX:-UsePerfData", f"-Djava.util.prefs.userRoot={temp}", "-m",
         "jdk.jshell/jdk.internal.jshell.tool.JShellToolProvider", "--execution", "local", "-"],
        input=checks, text=True, capture_output=True, timeout=60,
    )
if result.returncode or "PASS: network policy and cosmetic lookup" not in result.stdout:
    print(result.stdout)
    print(result.stderr)
    raise SystemExit(1)
print("PASS: network policy and cosmetic lookup")
