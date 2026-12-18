package net.veloclient.launcher.launch;

import com.google.gson.*;
import com.sun.net.httpserver.HttpServer;
import net.veloclient.launcher.AppVersion;
import org.junit.jupiter.api.Test;
import java.net.*;
import java.nio.file.*;
import java.util.*;
import static org.junit.jupiter.api.Assertions.*;

class GameOnly169UpdateFixtureTest {
 @Test void gameOnlyReleaseDownloadsAndSelectsExactCandidateWithoutAppReplacement() throws Exception {
  assertEquals("1.6.8",AppVersion.VERSION);
  List<String> versions=List.of("1.21.1","1.21.4","1.21.10","1.21.11","26.1","26.2","26.3");
  Path current=Path.of(System.getProperty("user.dir"));
  Path data=(Files.isDirectory(current.resolve(".qa-release/game"))?current:current.getParent()).resolve(".qa-release/game");
  Path cache=UpdateService.gameJarsDir();
  Files.deleteIfExists(cache.resolve("cache.properties"));
  Files.deleteIfExists(cache.resolve("1.21.11.jar"));
  HttpServer local=HttpServer.create(new InetSocketAddress("127.0.0.1",0),0);
  byte[] actual=Files.readAllBytes(data.resolve("velo-client-1.6.9+1.21.11.jar"));
  local.createContext("/candidate", x -> { x.sendResponseHeaders(200,actual.length);
    try(var body=x.getResponseBody()) {body.write(actual);} finally {x.close();}});
  local.start();
  try {
   String uri="http://127.0.0.1:"+local.getAddress().getPort()+"/candidate";
   var assets=new ArrayList<UpdateService.Asset>();
   for(String v:versions) {
    String n="velo-client-1.6.9+"+v+".jar";
    byte[] b=Files.readAllBytes(data.resolve(n));
    assets.add(new UpdateService.Asset(n,uri,b.length,UpdateService.sha256(b),100,assets.size()+1));
   }
   JsonArray candidates=JsonParser.parseString("[{\"tag_name\":\"v1.6.8\",\"draft\":false,\"prerelease\":false},{\"tag_name\":\"v1.6.9\",\"draft\":false,\"prerelease\":true}]").getAsJsonArray();
   var selected=UpdateService.pickRelease(candidates,false);
   assertEquals("1.6.9",UpdateService.tag(selected));
   var mods=UpdateService.modJars(assets,"1.6.9");
   assertEquals(new HashSet<>(versions),mods.keySet());
   var release=new UpdateService.Release("1.6.9","Game only","",true,null,Map.of("1.21.11",mods.get("1.21.11")));
   assertTrue(release.anything()); assertNull(release.installer()); assertNull(release.appZip()); assertNull(release.nativeZip());
   UpdateService.installModUpdates(release, x->{});
   assertArrayEquals(actual,GameJars.currentBytes("1.21.11"));
   assertArrayEquals(actual,Files.readAllBytes(cache.resolve("1.21.11.jar")));
   assertFalse(UpdateService.modJars(assets,"1.6.9").containsKey("1.21.11"));
  } finally { local.stop(0); Files.deleteIfExists(cache.resolve("cache.properties")); Files.deleteIfExists(cache.resolve("1.21.11.jar")); }
 }
}
