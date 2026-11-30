---
title: An empty IPv6-only member list cannot prove a dual-stack ASG reference only matches IPv4
author: MfgAkilae
date: 2026-11-30
branch: scratch/191-195-nsg-asg-family
id: l-ed8d3fb2
scope: repo
status: active
src: agent
touches:
  - "packages/engine/src/write-plan.ts#closesOnlyNsgWrites"
  - "packages/db/src/deployment-plan.ts#terraformPlanClosesOnly"
---

## Decided

An external ASG can support a Terraform batching exemption when the Version proves which addresses its selector matches. Two NICs with identical dual-stack address lists can produce identical Version records even when only one has joined the ASG on its IPv6 configuration.

## Tried and ruled out

Comparing only the pinned IPv4 addresses classified a switch from two literal IPv4 addresses to one ASG as closing, even when a separate NIC belonged to that ASG through IPv6. Including every IPv6 address on every dual-stack member would guess in the opposite direction. Applying that guess to a deny rule could hide an opening.

## Watch out

An empty IPv6-only member list excludes NICs that joined exclusively through IPv6. It says nothing about IPv6 configurations on NICs that also joined through IPv4. The distinction matters on both sides of the policy comparison.

In the code: packages/azure/src/resource-graph.ts builds ObservedExternalAsg, and packages/engine/src/write-plan.ts checks closesOnlyNsgWrites.
