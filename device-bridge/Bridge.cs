// Sends new scans from the biometric device to the hostel app. Runs on a PC on the device's network.
//   bridge.exe find <name>   shows the device user IDs whose name on the device contains <name>
//   bridge.exe               watches for new scans until it is stopped with Ctrl+C
//   bridge.exe check <address>   says whether the device answers at that address, and ends. Used by the app to find the device
//   bridge.exe app           the same, started by the app (Attendance > Connect device). Stops when the app closes its input
// It makes outgoing connections only, so no firewall port is needed. By itself it only reads from the device. Started by the app
// it also takes these lines on its input, and is the only thing here that changes the device. Faces stay on the device.
//   register <user> <floor>   opens the device's face screen for a user, or for a new one numbered above <floor> when <user> is 0
//   cancel                    closes that screen
//   remove <user>             deletes that user's face, unless they are a manager of the device
//   name <user> <name>        saves a user's name (UTF-8 in base64) on the device if it has none, so that it greets them by name
//   users                     lists the user IDs and whether each has a face (f) or is a manager (m). Never names or templates
//   reload                    reads USERS again
//
// Settings are read from bridge.env beside bridge.exe (keep that file private), one NAME=value per line:
//   DEVICE_IP, DEVICE_PORT (5005), DEVICE_MACHINE_ID (1), DEVICE_PASSWORD (only if the device has one)
//   API_URL   address of the app, for example https://example.com
//   API_KEY   from Attendance > Devices > Create API key
//   USERS     device user ID : resident ID, separated by commas, for example 1:20,2:35. Other users are ignored.
//             An app key works for one hostel only. For a resident of another hostel, create a device and key there, save it
//             as API_KEY_<NAME> and add the name: 4:50:GIRLS uses API_KEY_GIRLS.
//   MAX_AGE_MINUTES (5)   the app marks attendance at the time it receives a scan, so older scans are never sent
using System;
using System.Collections.Generic;
using System.IO;
using System.Net;
using System.Text;
using System.Text.RegularExpressions;
using System.Threading;

static class Bridge
{
    struct Scan { public int User, Verify; public DateTime At; }
    static readonly string Folder = AppDomain.CurrentDomain.BaseDirectory;
    static readonly string PositionFile = Path.Combine(Folder, "position.txt");
    static readonly Dictionary<string, string> Env = new Dictionary<string, string>();
    static readonly Dictionary<int, int> Residents = new Dictionary<int, int>();
    static readonly Dictionary<int, string> Keys = new Dictionary<int, string>();
    static string ip, url; static int port, machine, password, maxAge; static volatile bool stop;
    static readonly Queue<string> Asked = new Queue<string>(); static bool fromApp; static int registering; static DateTime giveUp;

    static int Main(string[] args)
    {
        if (args.Length == 2 && args[0] == "check") return Check(args[1]);
        bool first;
        using (new Mutex(true, "HostelDeviceBridge", out first))
        {
            if (!first) { Console.WriteLine("The bridge is already running on this computer."); return 1; }
            bool find = args.Length > 1 && args[0] == "find";
            bool app = args.Length == 1 && args[0] == "app";
            if (args.Length > 0 && !find && !app) { Console.WriteLine("Usage: bridge.exe   or   bridge.exe find <name>"); return 2; }
            fromApp = app; try { Load(!find); } catch (Exception e) { Console.WriteLine("Check bridge.env: " + e.Message); return 2; }
            Sdk.DotNet();
            if (find) return Find(string.Join(" ", args, 1, args.Length - 1));
            Console.CancelKeyPress += (s, e) => { e.Cancel = true; stop = true; };
            if (app) new Thread(() => { try { string line; while ((line = Console.In.ReadLine()) != null) lock (Asked) Asked.Enqueue(line.Trim()); } catch (IOException) { } stop = true; Thread.Sleep(8000); Environment.Exit(0); }) { IsBackground = true }.Start();
            Run(); return 0;
        }
    }

    // May run beside the bridge, so it is outside the single-instance rule. It reads the product code only.
    static int Check(string address)
    {
        try { Load(false, address); } catch (Exception e) { Console.WriteLine("Check bridge.env: " + e.Message); return 2; }
        Sdk.DotNet(); string code; if (!Sdk.Connect(machine, ip, port, password)) { Console.WriteLine("No device."); return 4; }
        bool ok = Sdk.ProductCode(machine, out code) && !string.IsNullOrWhiteSpace(code); Sdk.Disconnect(machine); Console.WriteLine(ok ? "Device: " + code.Trim() : "No device."); return ok ? 0 : 4;
    }

    static void Load(bool sending, string address = null)
    {
        foreach (var line in File.ReadAllLines(Path.Combine(Folder, "bridge.env"))) { int i = line.IndexOf('='); if (i > 0 && !line.StartsWith("#")) Env[line.Substring(0, i).Trim()] = line.Substring(i + 1).Trim(); }
        ip = address ?? Text("DEVICE_IP"); port = Int("DEVICE_PORT", 5005); machine = Int("DEVICE_MACHINE_ID", 1); password = Int("DEVICE_PASSWORD", 0); maxAge = Int("MAX_AGE_MINUTES", 5);
        if (!sending) return;
        url = Text("API_URL").TrimEnd('/');
        var u = new Uri(url); if (u.Scheme != "https" && !u.IsLoopback) throw new Exception("API_URL must start with https://");
        string users; if (!fromApp) users = Text("USERS"); else if (!Env.TryGetValue("USERS", out users)) users = ""; // the app can start with nobody and add people
        foreach (var pair in users.Split(','))
        {
            if (fromApp && pair.Trim() == "") continue;
            var p = pair.Trim().Split(':'); int user, resident; string key;
            if (p.Length < 2 || p.Length > 3 || !int.TryParse(p[0], out user) || !int.TryParse(p[1], out resident) || Residents.ContainsKey(user) || Residents.ContainsValue(resident)) throw new Exception("USERS must look like 1:20,2:35 or 4:50:GIRLS, with each user and resident once");
            string name = p.Length == 3 ? "API_KEY_" + p[2].Trim() : "API_KEY"; if (!Env.TryGetValue(name, out key) || key == "") { Say("Device user " + user + " is not active yet: " + name + " is empty."); continue; }
            Residents.Add(user, resident); Keys.Add(user, key);
        }
        if (Residents.Count == 0 && !fromApp) throw new Exception("no user has a key");
        ServicePointManager.SecurityProtocol = (SecurityProtocolType)3072; // TLS 1.2
    }
    static string Text(string name) { string v; if (!Env.TryGetValue(name, out v) || v == "") throw new Exception(name + " is missing"); return v; }
    static int Int(string name, int otherwise) { string v; int n; if (!Env.TryGetValue(name, out v) || v == "") return otherwise; if (!int.TryParse(v, out n) || n < 0) throw new Exception(name + " must be a number"); return n; }
    static void Say(string text) { Console.WriteLine(DateTime.Now.ToString("yyyy-MM-dd HH:mm:ss ") + text); }

    static int Find(string wanted)
    {
        if (!Sdk.Connect(machine, ip, port, password)) { Console.WriteLine("Could not connect to the device."); return 4; }
        try
        {
            int user, backup, privilege, enabled; var ids = new SortedSet<int>(); if (!Sdk.ReadUsers(machine)) { Console.WriteLine("Could not read the users: " + Sdk.LastError(machine)); return 4; }
            while (Sdk.NextUser(machine, out user, out backup, out privilege, out enabled)) ids.Add(user);
            int found = 0, unnamed = 0; string name;
            foreach (int id in ids) if (!Sdk.UserName(machine, id, out name) || string.IsNullOrWhiteSpace(name)) unnamed++; else if (name.IndexOf(wanted, StringComparison.OrdinalIgnoreCase) >= 0) { found++; Console.WriteLine("Device user " + id + ": " + name.Trim()); }
            Console.WriteLine(found + " of " + ids.Count + " users match. " + unnamed + " have no readable name."); return 0;
        }
        finally { Sdk.Disconnect(machine); }
    }

    static void Run()
    {
        Say("Bridge started for " + Residents.Count + " mapped users."); bool connected = false, told = false;
        while (!stop)
        {
            if (!connected)
            {
                connected = Sdk.Connect(machine, ip, port, password);
                if (connected) { Say("Connected to the device."); told = false; if (fromApp) ListUsers(); } else if (!told) { Say("Cannot reach the device. Trying again every 10 seconds."); told = true; }
            }
            if (connected && registering == 0 && !Poll()) { Say("Lost the device: " + Sdk.LastError(machine)); Sdk.Disconnect(machine); connected = false; }
            for (int i = 0; i < (connected ? 3 : 10) && !stop; i++) { Work(connected); Thread.Sleep(1000); }
        }
        if (registering > 0) Sdk.CloseFaceScreen(machine);
        if (connected) Sdk.Disconnect(machine); Say("Bridge stopped.");
    }

    // Does what the app asked for since the last time. All calls to the SDK stay on this one thread.
    static void Work(bool connected)
    {
        for (; ; )
        {
            string line; lock (Asked) { if (Asked.Count == 0) break; line = Asked.Dequeue(); }
            var p = line.Split(' '); int user = 0, floor = 0; if (p.Length > 1) int.TryParse(p[1], out user); if (p.Length > 2) int.TryParse(p[2], out floor);
            if (p[0] == "reload") { Residents.Clear(); Keys.Clear(); Env.Clear(); try { Load(true, ip); } catch (Exception e) { Say("The list of residents could not be read: " + e.Message); } }
            else if (!connected) { if (p[0] == "register") Say("Face " + user + ": not registered, the device is not connected."); }
            else if (p[0] == "users") ListUsers();
            else if (p[0] == "register" && registering == 0) Register(user, floor);
            else if (p[0] == "cancel" && registering > 0) EndRegister("it was cancelled");
            else if (p[0] == "remove" && user > 0) Remove(user);
            else if (p[0] == "name" && user > 0 && p.Length == 3) Name(user, p[2]);
        }
        if (registering > 0 && !connected) { Say("Face " + registering + ": not registered, the device was disconnected."); registering = 0; }
        if (registering > 0 && HasFace(registering)) EndRegister("");
        else if (registering > 0 && !Sdk.FaceScreenOpen(machine)) EndRegister("the device closed its face screen");
        else if (registering > 0 && DateTime.UtcNow > giveUp) EndRegister("no face was read in time");
    }
    // User ID and its marks: f has a face, m is a manager of the device. Null when the device did not answer.
    static SortedDictionary<int, string> People()
    {
        int user, backup, privilege, enabled; if (!Sdk.ReadUsers(machine)) return null; var all = new SortedDictionary<int, string>();
        while (Sdk.NextUser(machine, out user, out backup, out privilege, out enabled)) { string marks; if (!all.TryGetValue(user, out marks)) marks = ""; if (backup == Sdk.Face && !marks.Contains("f")) marks += "f"; if (privilege != 0 && !marks.Contains("m")) marks += "m"; all[user] = marks; }
        return all;
    }
    static bool HasFace(int user) { var all = People(); string marks; return all != null && all.TryGetValue(user, out marks) && marks.Contains("f"); }
    static void ListUsers() { var all = People(); if (all == null) return; var list = new List<string>(); foreach (var p in all) list.Add(p.Key + ":" + p.Value); Say("Device users: " + string.Join(",", list)); }

    static void Register(int user, int floor)
    {
        var all = People(); if (all == null) { Say("Face " + user + ": not registered, the device did not answer."); return; }
        if (user == 0) { user = floor; foreach (int id in all.Keys) user = Math.Max(user, id); user++; } // never a number that was used before
        else if (all.ContainsKey(user) && all[user].Contains("f")) { Say("Face " + user + ": registered."); return; }
        string said = Sdk.StartFace(machine, user);
        if (said == "Success") { registering = user; giveUp = DateTime.UtcNow.AddSeconds(60); Say("Face " + user + ": waiting for the person."); return; }
        Say("Face " + user + ": not registered, " + (said == "MenuProcessing" ? "someone is using the device's menu" : said == "DatabaseFull" ? "the device is full" : said == "RemoteEnrollAlreadyStarted" ? "the device is already registering someone" : "the device answered: " + said) + ".");
    }
    // The face may have been saved at the last moment, so the device is asked before saying that it was not.
    static void EndRegister(string why)
    {
        int user = registering; registering = 0; if (Sdk.FaceScreenOpen(machine)) Sdk.CloseFaceScreen(machine);
        Say("Face " + user + ": " + (why == "" || HasFace(user) ? "registered." : "not registered, " + why + ".")); ListUsers();
    }
    // Names are not printed, because the output is kept in a log.
    static void Name(int user, string encoded)
    {
        string name, now; try { name = Encoding.UTF8.GetString(Convert.FromBase64String(encoded)); } catch (FormatException) { return; }
        // Asked twice, with a check in between that the device answers and knows the user, so a lost answer is not taken for a missing name.
        for (int i = 0; i < 2; i++)
        {
            if (Sdk.UserName(machine, user, out now) && !string.IsNullOrWhiteSpace(now)) { Say("Name " + user + ": kept."); return; }
            var all = People(); if (all == null || !all.ContainsKey(user)) { Say("Name " + user + ": not saved."); return; }
        }
        bool ok = Sdk.SetUserName(machine, user, name) && Sdk.UserName(machine, user, out now) && !string.IsNullOrWhiteSpace(now); Say("Name " + user + ": " + (ok ? "saved." : "not saved."));
    }
    static void Remove(int user)
    {
        var all = People(); if (all == null) return; string marks; // the app asks again when it connects next
        if (!all.TryGetValue(user, out marks) || !marks.Contains("f")) Say("Face " + user + ": removed.");
        else if (marks.Contains("m")) Say("Face " + user + ": not removed, they are a manager of the device.");
        else
        {
            bool gone = Sdk.DeleteFace(machine, user) && !HasFace(user); string name; var left = People();
            // Their name goes too, unless the device still knows them, for example by a finger.
            if (gone && left != null && !left.ContainsKey(user) && Sdk.UserName(machine, user, out name) && !string.IsNullOrWhiteSpace(name)) Sdk.SetUserName(machine, user, "");
            Say("Face " + user + ": " + (gone ? "removed." : "not removed yet, the device refused.")); ListUsers();
        }
    }

    // Handles every scan after the saved position. The device keeps its logs, so nothing is lost while the bridge or the internet is down.
    static bool Poll()
    {
        int start, end, next; if (!Sdk.LogRange(machine, out start, out end)) return false;
        if (!File.Exists(PositionFile) || !int.TryParse(File.ReadAllText(PositionFile), out next)) { Save(end); Say("Watching for new scans. Earlier scans are left alone."); return true; }
        if (next > end || next < start) { Say("The device's logs were cleared. Continuing from the newest."); Save(end); return true; }
        if (next == end) return true;
        end = Math.Min(end, next + 200); if (!Sdk.ReadLogs(machine, next, end)) return false;
        var scans = new List<Scan>(); int user, verify; string when; DateTime at, now;
        while (Sdk.NextLog(machine, out user, out verify, out when)) { DateTime.TryParse(when, out at); scans.Add(new Scan { User = user, Verify = verify & 255, At = at }); }
        if (scans.Count != end - next) { Say("Expected " + (end - next) + " scans but read " + scans.Count + ". Trying again."); return false; }
        if (!Sdk.Time(machine, out when) || !DateTime.TryParse(when, out now)) return false;
        foreach (var s in scans) { if (stop || !Handle(s, now)) return true; Save(++next); }
        return true;
    }
    static void Save(int next) { File.WriteAllText(PositionFile, next.ToString()); }

    // Returns false when the scan must be tried again.
    static bool Handle(Scan s, DateTime now)
    {
        int resident; string who = "Scan by device user " + s.User + " at " + s.At.ToString("HH:mm:ss") + ": ";
        if (s.Verify >= 10 && s.Verify <= 23) return true; // door and alarm entries, not people
        if (!Residents.TryGetValue(s.User, out resident)) { Say(who + "ignored, this user is not linked to a resident."); return true; }
        if (Math.Abs((now - s.At).TotalMinutes) > maxAge) { Say(who + "NOT SENT, it is more than " + maxAge + " minutes from the device's time. Mark resident " + resident + " by hand if needed."); return true; }
        string answer; int code = Send(resident, Keys[s.User], s.At.ToString("yyyyMMddHHmmss"), out answer);
        if (code == 200) { Say(who + "resident " + resident + " " + (answer.Contains("checked") || answer.Contains("already") ? "" : "marked ") + answer + "."); return true; }
        if (code == 0 || code == 429 || code >= 500) { Say(who + "the app did not answer (" + answer + "). Trying again."); return false; }
        Say(who + "NOT RECORDED for resident " + resident + ": " + answer); return true;
    }

    static int Send(int resident, string key, string scan, out string answer)
    {
        try
        {
            var r = (HttpWebRequest)WebRequest.Create(url + "/api/integrations/attendance"); r.Method = "POST"; r.ContentType = "application/json"; r.Timeout = 20000; r.AllowAutoRedirect = false; r.Headers["x-api-key"] = key;
            byte[] body = Encoding.UTF8.GetBytes("{\"resident_id\":" + resident + ",\"scan\":\"" + scan + "\"}"); using (var o = r.GetRequestStream()) o.Write(body, 0, body.Length);
            using (var a = (HttpWebResponse)r.GetResponse()) return Answer(a, out answer);
        }
        catch (WebException e) { var a = e.Response as HttpWebResponse; if (a == null) { answer = e.Status.ToString(); return 0; } using (a) return Answer(a, out answer); }
    }
    static int Answer(HttpWebResponse a, out string answer)
    {
        string text; using (var s = new StreamReader(a.GetResponseStream())) text = s.ReadToEnd();
        var m = Regex.Match(text, "\"(?:status|error)\":\"([^\"]*)\""); int code = (int)a.StatusCode;
        if (code == 200 && !m.Success) { answer = "unexpected answer"; return 500; } // not the app, so do not count it as recorded
        answer = m.Success ? m.Groups[1].Value : "HTTP " + code; return code;
    }
}
