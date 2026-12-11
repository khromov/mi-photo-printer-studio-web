// pocket-print-rfcomm (macOS): the bridge's link to the printer, via IOBluetooth.
//
//   pocket-print-rfcomm list
//       Paired Bluetooth devices as JSON on stdout: [{"name": …, "address": "AA:BB:…"}].
//       Reads the system's list of paired devices; no scan, no radio traffic.
//
//   pocket-print-rfcomm connect <address> <channel>
//       Opens RFCOMM channel <channel> to the paired device <address> and relays raw bytes:
//       stdin → printer, printer → stdout. Status lines on stderr:
//         READY mtu=<n>            the channel is open
//         ERROR <stage> <detail>   could not open (exits non-zero)
//         CLOSED                   the printer or the link ended it (exit 2)
//       EOF on stdin closes the channel and the connection (exit 0).
//
// Opening the channel by number is the point: the printer does not advertise its print
// channel in SDP, so lookups by service type (what browsers do) never reach it.
//
// Build: swiftc -O -o pocket-print-rfcomm rfcomm.swift
import Foundation
import IOBluetooth

func status(_ line: String) {
    FileHandle.standardError.write((line + "\n").data(using: .utf8)!)
}

func hex(_ code: IOReturn) -> String {
    String(format: "0x%08x", UInt32(bitPattern: code))
}

/// "da-7e-3c-95-b1-46" → "DA:7E:3C:95:B1:46".
func displayAddress(_ device: IOBluetoothDevice) -> String {
    (device.addressString ?? "").replacingOccurrences(of: "-", with: ":").uppercased()
}

func list() -> Never {
    let devices = (IOBluetoothDevice.pairedDevices() as? [IOBluetoothDevice]) ?? []
    let entries: [[String: String]] = devices.map {
        ["name": $0.name ?? "", "address": displayAddress($0)]
    }
    let json = try! JSONSerialization.data(withJSONObject: entries, options: [])
    FileHandle.standardOutput.write(json)
    FileHandle.standardOutput.write("\n".data(using: .utf8)!)
    exit(0)
}

final class Relay: NSObject, IOBluetoothRFCOMMChannelDelegate {
    func rfcommChannelData(_ channel: IOBluetoothRFCOMMChannel!, data: UnsafeMutableRawPointer!, length: Int) {
        FileHandle.standardOutput.write(Data(bytes: data, count: length))
    }

    func rfcommChannelClosed(_ channel: IOBluetoothRFCOMMChannel!) {
        status("CLOSED")
        exit(2)
    }
}

func connect(address: String, channelNumber: UInt8) -> Never {
    let hyphenated = address.replacingOccurrences(of: ":", with: "-")
    guard let device = IOBluetoothDevice(addressString: hyphenated) else {
        status("ERROR address \(address)")
        exit(64)
    }
    if !device.isConnected() {
        let result = device.openConnection()
        if result != kIOReturnSuccess {
            // 0xe00002d6 (timeout): the printer is off, asleep, out of range or busy.
            status("ERROR baseband \(hex(result))")
            exit(3)
        }
    }
    let relay = Relay()
    var channel: IOBluetoothRFCOMMChannel? = nil
    let result = device.openRFCOMMChannelSync(&channel, withChannelID: channelNumber, delegate: relay)
    guard result == kIOReturnSuccess, let open = channel else {
        status("ERROR rfcomm \(hex(result))")
        device.closeConnection()
        exit(4)
    }
    status("READY mtu=\(open.getMTU())")

    // stdin → printer. Writes happen on the main run loop, where the channel lives.
    Thread {
        while true {
            let data = FileHandle.standardInput.availableData
            if data.isEmpty {
                DispatchQueue.main.async {
                    open.setDelegate(nil)
                    open.close()
                    device.closeConnection()
                    exit(0)
                }
                return
            }
            DispatchQueue.main.sync {
                let mtu = max(1, Int(open.getMTU()))
                var offset = 0
                while offset < data.count {
                    var chunk = data.subdata(in: offset..<min(offset + mtu, data.count))
                    let count = chunk.count
                    let written = chunk.withUnsafeMutableBytes {
                        open.writeSync($0.baseAddress, length: UInt16(count))
                    }
                    if written != kIOReturnSuccess {
                        status("ERROR write \(hex(written))")
                        exit(5)
                    }
                    offset += count
                }
            }
        }
    }.start()

    withExtendedLifetime(relay) { RunLoop.main.run() }
    exit(0)
}

let args = CommandLine.arguments
switch args.count > 1 ? args[1] : "" {
case "list":
    list()
case "connect" where args.count == 4:
    guard let number = UInt8(args[3]), (1...30).contains(number) else {
        status("ERROR channel \(args[3])")
        exit(64)
    }
    connect(address: args[2], channelNumber: number)
default:
    status("usage: pocket-print-rfcomm list | connect <address> <channel>")
    exit(64)
}
