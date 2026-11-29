import { azureRead as read, deploymentArm as arm } from "@nsgfw/azure";
import { credential, transport } from "./transport.mjs";

export * from "@nsgfw/azure";
export const armCredential = () => credential;
export const azureRead = (credential, budget) =>
  read(credential, budget, transport);
export const deploymentArm = (credential, budget) =>
  arm(credential, budget, transport);
