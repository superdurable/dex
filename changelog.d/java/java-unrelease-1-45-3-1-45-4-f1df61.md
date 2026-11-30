---
section: Fixed
---
- Workers accept omitted input for inputless RPCs, including calls from TypeScript Clients before 1.45.8 that failed with **Value has no concrete kind**. RPCs that declare input still reject omissions with **ValueMappingException**. (#2034)
- Documentation: **Attribute.get** and **AttributeMap.get** now list the primitive and wrapper types whose unset read is false or zero; other types read as null. **AttributeMap.get** now documents **AttributeMapNotLoadedException**. Behavior is unchanged.
