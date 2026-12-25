// Read-only check of a biometric device: does it speak the supplied SDK's protocol, and what does it support?
// It changes no settings, users or logs. Usage: probe.exe <ip> [port] [machine id]
// If the device has a communication password, set DEVICE_PASSWORD first.
using System;
using System.Net.Sockets;

static class Probe
{
    static int Main(string[] args)
    {
        int port = 5005, machine = 1, password = 0; string secret = Environment.GetEnvironmentVariable("DEVICE_PASSWORD");
        if (args.Length < 1 || (args.Length > 1 && !int.TryParse(args[1], out port)) || (args.Length > 2 && !int.TryParse(args[2], out machine)) || (!string.IsNullOrEmpty(secret) && !int.TryParse(secret, out password)))
        {
            Console.WriteLine("Usage: probe.exe <ip> [port, default 5005] [machine id, default 1]\nDEVICE_PASSWORD must be a number if it is set."); return 2;
        }
        string ip = args[0];
        try
        {
            Sdk.DotNet(); Console.WriteLine("SDK loaded.");
            if (!Listening(ip, port)) { Console.WriteLine("FAILED: nothing accepts connections at " + ip + ":" + port + ". Check the IP address, the port, and that this computer is on the same network."); return 3; }
            Console.WriteLine("Something is listening at " + ip + ":" + port + ".");
            if (!Sdk.Connect(machine, ip, port, password))
            {
                Console.WriteLine("FAILED: it did not complete the SDK handshake: " + Sdk.LastError(machine) + ". Check the machine ID and communication password. If both are right, this device does not use this SDK's protocol."); return 4;
            }
        }
        catch (DllNotFoundException e) { Console.WriteLine("FAILED: the SDK did not load: " + e.Message); return 5; }

        try { Console.WriteLine("CONNECTED through the SDK."); Report(machine); return 0; }
        finally { Sdk.Disconnect(machine); Console.WriteLine("Disconnected."); }
    }

    static bool Listening(string ip, int port)
    {
        using (var c = new TcpClient())
        {
            try { return c.ConnectAsync(ip, port).Wait(5000) && c.Connected; } catch (AggregateException) { return false; }
        }
    }

    static void Report(int m)
    {
        string text; int big, company, type, version, value;
        Show("Product code", Sdk.ProductCode(m, out text), text, m);
        Show("Serial number", Sdk.SerialNumber(m, out text), text, m);
        Show("Model", Sdk.Model(m, out big, out company, out type, out version), "type " + type + ", version " + version + ", long user IDs " + (big == 1 ? "yes" : "no"), m);
        Show("Device time", Sdk.Time(m, out text), text, m);
        Console.WriteLine("  Fingers per user (as reported): " + Sdk.FingersPerUser(m));
        string[] names = { "Managers", "Users", "Fingerprints", "Passwords", "Management logs", "Attendance logs", "Cards", null, "Faces", null, "Unread attendance logs" };
        for (int i = 0; i < names.Length; i++) if (names[i] != null) Show(names[i], Sdk.Status(m, i + 1, out value), value.ToString(), m);
        Show("Attendance log positions", Sdk.Request(m, "GetGLogPosInfo", out text), text, m);
        Show("Enrollment from the PC", Sdk.Request(m, "QueryRemoteEnrollStatus", out text), text, m);
        // Live events are sent by the device to this address; the computer would have to accept incoming connections.
        Show("Where the device sends live events", Sdk.Request(m, "GetLogServerSetting", out text), text, m);
        Users(m); Logs(m);
    }

    // User IDs and what each has enrolled. Names and templates are never requested.
    static void Users(int m)
    {
        int user, backup, privilege, enabled, items = 0;
        if (!Sdk.ReadUsers(m)) { Show("User list", false, null, m); return; }
        Console.WriteLine("  User list:");
        while (items < 100000 && Sdk.NextUser(m, out user, out backup, out privilege, out enabled))
        {
            items++;
            string kind = backup >= 0 && backup <= 9 ? "finger " + backup : backup == 10 ? "password" : backup == 11 ? "card" : backup == 17 ? "face" : "type " + backup;
            Console.WriteLine("    user " + user + ": " + kind + ", level " + privilege + ", enabled value " + enabled);
        }
        Console.WriteLine("    " + items + " enrolled items");
    }

    // Reads one record first. The manual does not say whether reading by position marks records as read, so it stops if that read fails or the unread count drops.
    // On the Z903 the end position is not included in the range.
    static void Logs(int m)
    {
        const int unread = 11; int before, after, start, end;
        if (!Sdk.Status(m, unread, out before) || !Sdk.LogRange(m, out start, out end)) { Show("Attendance log records", false, null, m); return; }
        int count = end - start;
        if (count < 1) { Console.WriteLine("  Attendance log records: none on the device"); return; }
        Console.WriteLine("  Attendance log records, position " + start + " only:"); if (Read(m, start, start + 1) != 1) { Console.WriteLine("  STOPPED: expected exactly one record."); return; }
        if (!Sdk.Status(m, unread, out after) || after < before) { Console.WriteLine("  STOPPED: the unread count went from " + before + " to " + after + " after one record."); return; }
        int wanted = Math.Min(count, 200);
        Console.WriteLine("  Attendance log records, " + wanted + " from position " + start + ":"); int got = Read(m, start, start + wanted);
        Console.WriteLine("  Records read: " + got + " of " + wanted);
        bool ok = Sdk.Status(m, unread, out after); Show("Unread attendance logs before and after", ok, before + " and " + after, m);
    }

    static int Read(int m, int start, int end)
    {
        int user, verify, n = 0; string when;
        if (!Sdk.ReadLogs(m, start, end)) { Show("Read", false, null, m); return 0; }
        while (n < 100000 && Sdk.NextLog(m, out user, out verify, out when)) { n++; Console.WriteLine("    user " + user + ", " + when + ", verified by " + (verify & 255) + ", attendance status " + (verify >> 8 & 255) + ", raw " + verify); }
        return n;
    }

    static void Show(string name, bool ok, string value, int machine)
    {
        Console.WriteLine("  " + name + ": " + (ok ? value : "NOT AVAILABLE, " + Sdk.LastError(machine)));
    }
}
