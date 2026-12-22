// The part of the dashboard's state (GET /api/state) the menu bar app reads. Fields the app
// does not know are ignored, and the ones it reads are optional where an older minitart may
// not send them.

import Foundation

public struct State: Decodable, Sendable {
  public var now: Double
  public var vms: [Vm]
  public var queued: [Queued]
  public var draining: Bool
  public var blocked: String?
  public var githubError: String?
  public var shortOfMemory: String?
  /// Present once the GitHub App exists.
  public var app: Present?
  public var repos: [Present]
  public var today: Today?
  public var health: [Check]?
  /// minitart's version: sent since the menu bar app exists.
  public var version: String?
  /// The version minitart is draining to restart as, when Homebrew replaced it.
  public var restartsAs: String?
  /// The tailnet addresses the dashboard is also served at.
  public var tailnet: [String]?
  /// The kinds whose runner GitHub stops giving jobs within a week, or already has: past
  /// first. Sent since the runner's date is checked.
  public var outdated: [Outdated]?

  public struct Present: Decodable, Sendable {
    public init(from decoder: Decoder) throws {}
  }

  public struct Today: Decodable, Sendable {
    public var passed: Int?
    public var finished: Int
  }

  public struct Vm: Decodable, Sendable {
    public var name: String
    public var repo: String
    public var pool: String
    public var status: String
    public var createdAt: Double
    public var jobAt: Double?
    public var job: Job?
  }

  public struct Job: Decodable, Sendable {
    public var name: String
    public var workflow: String
    public var url: String
    public var actor: String?
  }

  public struct Outdated: Decodable, Sendable {
    public var pool: String
    public var past: Bool
    public var why: String
  }

  public struct Queued: Decodable, Sendable {
    public var repo: String
    public var name: String
    public var pool: String?
    public var note: String?
    public var createdAt: String
  }

  public struct Check: Decodable, Sendable {
    public var id: String
    public var ok: Bool
    public var title: String
    public var detail: String
    public var optional: Bool?
    /// Present when `minitart doctor --fix` can put it right: commands, some with the password.
    public var sudo: [[String]]?
    public var commands: [Present]?
    /// The minitart command that does it: `minitart start` on a Mac never set up. Absent from
    /// a minitart whose `start` does not set the Mac up.
    public var by: String?

    public var fixable: Bool { sudo != nil || commands != nil }
  }

  public static func decode(_ data: Data) throws -> State {
    try JSONDecoder().decode(State.self, from: data)
  }
}
