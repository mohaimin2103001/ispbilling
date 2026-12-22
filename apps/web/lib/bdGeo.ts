import districtsData from "../data/bd-geo/districts.json";
import divisionsData from "../data/bd-geo/divisions.json";
import thanaData from "../data/bd-geo/thana.json";

export interface BdDivision {
  id: string;
  name: string;
  bn_name: string;
}

export interface BdDistrict {
  id: string;
  division_id: string;
  name: string;
  bn_name: string;
}

export interface BdThana {
  id: string;
  district_id: string;
  name: string;
  bn_name: string;
}

export const BD_DIVISIONS: BdDivision[] = (divisionsData.divisions ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
export const BD_DISTRICTS: BdDistrict[] = (districtsData.districts ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));
export const BD_THANAS: BdThana[] = (thanaData.thana ?? []).slice().sort((a, b) => a.name.localeCompare(b.name));

function eqNorm(a: string, b: string): boolean {
  return a.trim().toLowerCase() === b.trim().toLowerCase();
}

export function getDistrictsForDivision(divisionName: string): BdDistrict[] {
  if (!divisionName.trim()) return [];
  const div = BD_DIVISIONS.find((d) => eqNorm(d.name, divisionName) || eqNorm(d.bn_name, divisionName) || d.id === divisionName);
  if (!div) return [];
  return BD_DISTRICTS.filter((dist) => dist.division_id === div.id);
}

export function getThanasForDistrict(districtName: string, divisionName?: string): BdThana[] {
  if (!districtName.trim()) return [];
  const div = divisionName
    ? BD_DIVISIONS.find((d) => eqNorm(d.name, divisionName) || eqNorm(d.bn_name, divisionName) || d.id === divisionName)
    : undefined;
  const dist = BD_DISTRICTS.find(
    (d) =>
      (!div || d.division_id === div.id) &&
      (eqNorm(d.name, districtName) || eqNorm(d.bn_name, districtName) || d.id === districtName),
  );
  if (!dist) return [];
  return BD_THANAS.filter((t) => t.district_id === dist.id);
}
