<#
pocket-print-rfcomm (Windows): the bridge's link to the printer, via Winsock Bluetooth (AF_BTH).

    powershell -NoProfile -ExecutionPolicy Bypass -File rfcomm.ps1 list
        Paired Bluetooth devices as JSON on stdout: [{"name": ..., "address": "AA:BB:..."}].
        BluetoothFindFirstDevice with fIssueInquiry = false: remembered devices only, no scan.

    ... -File rfcomm.ps1 connect <address> <channel>
        Opens RFCOMM channel <channel> (SOCKADDR_BTH.port) to <address> and relays raw bytes:
        stdin -> printer, printer -> stdout. Status lines on stderr: READY mtu=0 /
        ERROR <stage> <detail> / CLOSED. EOF on stdin closes the socket (exit 0).

Uses only what ships with Windows: Windows PowerShell 5.1 and its built-in C# compiler
(C# 5 syntax below). Same contract as the macOS helper.
#>
param(
    [Parameter(Position = 0)][string]$Command,
    [Parameter(Position = 1)][string]$Address,
    [Parameter(Position = 2)][int]$Channel = 1
)
$ErrorActionPreference = 'Stop'

Add-Type -Language CSharp -TypeDefinition @'
using System;
using System.IO;
using System.Net;
using System.Net.Sockets;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;

public static class PocketPrintRfcomm
{
    [StructLayout(LayoutKind.Sequential)]
    private struct SYSTEMTIME { public ushort Year, Month, DayOfWeek, Day, Hour, Minute, Second, Milliseconds; }

    [StructLayout(LayoutKind.Sequential, CharSet = CharSet.Unicode)]
    private struct BLUETOOTH_DEVICE_INFO
    {
        public uint dwSize;
        public ulong Address;
        public uint ulClassofDevice;
        public int fConnected;
        public int fRemembered;
        public int fAuthenticated;
        public SYSTEMTIME stLastSeen;
        public SYSTEMTIME stLastUsed;
        [MarshalAs(UnmanagedType.ByValTStr, SizeConst = 248)] public string szName;
    }

    [StructLayout(LayoutKind.Sequential)]
    private struct BLUETOOTH_DEVICE_SEARCH_PARAMS
    {
        public uint dwSize;
        public int fReturnAuthenticated;
        public int fReturnRemembered;
        public int fReturnUnknown;
        public int fReturnConnected;
        public int fIssueInquiry;
        public byte cTimeoutMultiplier;
        public IntPtr hRadio;
    }

    [DllImport("bthprops.cpl", SetLastError = true)]
    private static extern IntPtr BluetoothFindFirstDevice(ref BLUETOOTH_DEVICE_SEARCH_PARAMS search, ref BLUETOOTH_DEVICE_INFO info);

    [DllImport("bthprops.cpl", SetLastError = true)]
    private static extern bool BluetoothFindNextDevice(IntPtr find, ref BLUETOOTH_DEVICE_INFO info);

    [DllImport("bthprops.cpl", SetLastError = true)]
    private static extern bool BluetoothFindDeviceClose(IntPtr find);

    private const int AF_BTH = 32;
    private const int BTHPROTO_RFCOMM = 3;

    /// <summary>SOCKADDR_BTH (packed, 30 bytes): family, btAddr, serviceClassId, port.</summary>
    private sealed class BluetoothEndPoint : EndPoint
    {
        private readonly ulong address;
        private readonly int port;

        public BluetoothEndPoint(ulong address, int port) { this.address = address; this.port = port; }

        public override AddressFamily AddressFamily { get { return (AddressFamily)AF_BTH; } }

        public override SocketAddress Serialize()
        {
            SocketAddress sa = new SocketAddress((AddressFamily)AF_BTH, 30);
            for (int i = 0; i < 8; i++) sa[2 + i] = (byte)(address >> (8 * i));
            // serviceClassId (bytes 10..25) stays zero: a non-zero port selects the channel.
            for (int i = 0; i < 4; i++) sa[26 + i] = (byte)(port >> (8 * i));
            return sa;
        }

        public override EndPoint Create(SocketAddress socketAddress) { return this; }
    }

    private static string Display(ulong address)
    {
        StringBuilder sb = new StringBuilder();
        for (int i = 5; i >= 0; i--)
        {
            if (sb.Length > 0) sb.Append(':');
            sb.Append(((byte)(address >> (8 * i))).ToString("X2"));
        }
        return sb.ToString();
    }

    private static string JsonString(string value)
    {
        StringBuilder sb = new StringBuilder("\"");
        foreach (char c in value ?? "")
        {
            if (c == '"' || c == '\\') sb.Append('\\').Append(c);
            // Pure ASCII out: the console's code page would garble (or break) anything else.
            else if (c < ' ' || c > '~') sb.Append("\\u").Append(((int)c).ToString("x4"));
            else sb.Append(c);
        }
        return sb.Append('"').ToString();
    }

    public static string ListJson()
    {
        BLUETOOTH_DEVICE_SEARCH_PARAMS search = new BLUETOOTH_DEVICE_SEARCH_PARAMS();
        search.dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_SEARCH_PARAMS));
        search.fReturnAuthenticated = 1;
        search.fReturnRemembered = 1;
        search.fReturnConnected = 1;
        search.fReturnUnknown = 0;
        search.fIssueInquiry = 0;
        BLUETOOTH_DEVICE_INFO info = new BLUETOOTH_DEVICE_INFO();
        info.dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO));

        StringBuilder json = new StringBuilder("[");
        IntPtr find = BluetoothFindFirstDevice(ref search, ref info);
        if (find != IntPtr.Zero)
        {
            do
            {
                if (info.fRemembered != 0 || info.fAuthenticated != 0)
                {
                    if (json.Length > 1) json.Append(',');
                    json.Append("{\"name\":").Append(JsonString(info.szName))
                        .Append(",\"address\":").Append(JsonString(Display(info.Address))).Append('}');
                }
                info.dwSize = (uint)Marshal.SizeOf(typeof(BLUETOOTH_DEVICE_INFO));
            } while (BluetoothFindNextDevice(find, ref info));
            BluetoothFindDeviceClose(find);
        }
        return json.Append(']').ToString();
    }

    public static int Connect(string address, int channel)
    {
        ulong bt = Convert.ToUInt64(address.Replace(":", "").Replace("-", ""), 16);
        Socket socket;
        try
        {
            socket = new Socket((AddressFamily)AF_BTH, SocketType.Stream, (ProtocolType)BTHPROTO_RFCOMM);
            socket.Connect(new BluetoothEndPoint(bt, channel));
        }
        catch (SocketException error)
        {
            Console.Error.WriteLine((error.SocketErrorCode == SocketError.TimedOut ? "ERROR baseband " : "ERROR rfcomm ") + error.SocketErrorCode);
            return 4;
        }
        Console.Error.WriteLine("READY mtu=0");
        Console.Error.Flush();

        NetworkStream link = new NetworkStream(socket, true);
        Stream stdin = Console.OpenStandardInput();
        Stream stdout = Console.OpenStandardOutput();

        Thread pump = new Thread(delegate ()
        {
            byte[] buffer = new byte[4096];
            try
            {
                int n;
                while ((n = stdin.Read(buffer, 0, buffer.Length)) > 0) link.Write(buffer, 0, n);
                socket.Shutdown(SocketShutdown.Both);
                socket.Close();
                Environment.Exit(0);
            }
            catch (Exception error)
            {
                Console.Error.WriteLine("ERROR write " + error.Message);
                Environment.Exit(5);
            }
        });
        pump.IsBackground = true;
        pump.Start();

        byte[] incoming = new byte[4096];
        try
        {
            int n;
            while ((n = link.Read(incoming, 0, incoming.Length)) > 0)
            {
                stdout.Write(incoming, 0, n);
                stdout.Flush();
            }
        }
        catch (IOException) { }
        Console.Error.WriteLine("CLOSED");
        return 2;
    }
}
'@

switch ($Command) {
    'list' {
        [Console]::Out.WriteLine([PocketPrintRfcomm]::ListJson())
        exit 0
    }
    'connect' {
        if ($Address -notmatch '^[0-9A-Fa-f]{2}([:-][0-9A-Fa-f]{2}){5}$' -or $Channel -lt 1 -or $Channel -gt 30) {
            [Console]::Error.WriteLine('ERROR arguments')
            exit 64
        }
        exit [PocketPrintRfcomm]::Connect($Address, $Channel)
    }
    default {
        [Console]::Error.WriteLine('usage: rfcomm.ps1 list | connect <address> <channel>')
        exit 64
    }
}
